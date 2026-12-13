package app.hapi.companion.feature.terminal

import android.app.Application
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performFirstLinkClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.TextLayoutResult
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class TerminalScreenInputTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `Direct sends committed IME text and hardware keys without command submission`() {
        val snapshot = TerminalEmulator().snapshot()
        val state = mutableStateOf(TerminalUiState(
            status = TerminalStatus.Connected,
            session = TerminalSessionUi(loaded = true, active = true),
            snapshot = snapshot,
            fontSizeSp = 13,
        ))
        val writes = mutableListOf<String>()
        lateinit var root: View
        lateinit var oldInput: InputConnection
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val view = LocalView.current
                SideEffect { root = view }
                TerminalInputArea(state.value, onWrite = { writes += it })
            }
        }
        compose.onNodeWithTag("terminal-direct-input").assertDoesNotExist()
        compose.onNodeWithText("Direct").performClick()
        compose.onNodeWithTag("terminal-direct-input").assertExists()
        compose.onNodeWithText("Ctrl").performClick()
        compose.runOnIdle {
            checkNotNull(root.terminalKeyboard()).requestFocus()
        }
        compose.waitForIdle()
        compose.runOnIdle {
            val field = checkNotNull(root.terminalKeyboard())
            oldInput = checkNotNull(field.onCreateInputConnection(EditorInfo()))
            assertTrue(oldInput.commitText("c", 1))
            assertTrue(oldInput.commitText("c", 1))
            assertTrue(oldInput.setComposingText("n", 1))
            assertTrue(oldInput.setComposingText("ni", 1))
            assertEquals(listOf("\u0003", "c"), writes)
            assertTrue(oldInput.commitText("你", 1))
            assertTrue(oldInput.finishComposingText())
            assertTrue(oldInput.deleteSurroundingText(1, 0))
            assertTrue(field.onKeyDown(KeyEvent.KEYCODE_DPAD_UP, KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DPAD_UP)))
            assertTrue(oldInput.performEditorAction(EditorInfo.IME_ACTION_NONE))
            assertEquals(listOf("\u0003", "c", "你", "\u007f", "\u001b[A", "\r"), writes)
            assertTrue(oldInput.setComposingText("pending", 1))
            state.value = state.value.copy(status = TerminalStatus.Idle)
        }
        compose.waitForIdle()
        compose.runOnIdle {
            assertFalse(oldInput.commitText("pending", 1))
            assertEquals(6, writes.size)
            state.value = state.value.copy(status = TerminalStatus.Connected)
        }
        compose.onNodeWithText("Command").performClick()
        compose.onNodeWithTag("terminal-direct-input").assertDoesNotExist()
        compose.runOnIdle {
            assertFalse(oldInput.commitText("stale", 1))
            assertEquals(6, writes.size)
        }
    }

    @Test
    fun `buffer action preserves wrap spaces, trims padding and fences embedded backticks`() {
        val lines = listOf(line("first "), line("phrase  ", wrapped = true), line("````  "), line("   "))
        val snapshot = TerminalEmulator().snapshot().copy(lines = lines)
        val writes = mutableListOf<String>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalDraftActions(snapshot, supported = true, selection = null) { writes += it }
            }
        }
        compose.onNodeWithTag("terminal-quote-buffer").performClick()
        compose.runOnIdle {
            assertEquals(listOf("### Terminal output\n\n`````text\nfirst phrase\n````\n`````"), writes)
        }
    }

    @Test
    fun `selection quotes only the range the grid selected`() {
        val snapshot = TerminalEmulator().snapshot().copy(lines = listOf(line("left middle right")))
        val selection = TerminalSelectionState()
        val quotes = mutableListOf<String>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalDraftActions(
                    snapshot = snapshot,
                    supported = true,
                    selection = selection.text(),
                ) { quotes += it }
            }
        }
        // Nothing selected yet is not a reason to quote the buffer instead: the target stands disabled.
        compose.onNodeWithTag("terminal-quote-select").performClick()
        compose.runOnIdle { assertEquals(emptyList(), quotes) }
        compose.runOnIdle {
            selection.begin(snapshot, TerminalCellPosition(line = 0, column = 5))
            selection.extend(TerminalCellPosition(line = 0, column = 11))
        }
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-quote-select").performClick()
        compose.runOnIdle { assertEquals(listOf("### Terminal selection\n\n```text\nmiddle\n```"), quotes) }
        // The whole-buffer target is the other one, and its heading is the other label.
        compose.onNodeWithTag("terminal-quote-buffer").performClick()
        compose.runOnIdle {
            assertEquals(
                listOf(
                    "### Terminal selection\n\n```text\nmiddle\n```",
                    "### Terminal output\n\n```text\nleft middle right\n```",
                ),
                quotes,
            )
        }
    }

    @Test
    fun `manual paste dialog sends the typed text verbatim and holds a blank draft`() {
        // Web `terminal.paste.fallback*`: the clipboard read failed, so the user
        // supplies the text; blank input cannot be sent.
        val pasted = mutableListOf<String>()
        var dismissed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalManualPasteDialog(
                    onDismiss = { dismissed += 1 },
                    onPaste = { pasted += it },
                )
            }
        }
        compose.onNodeWithTag("terminal-paste-confirm").assertIsNotEnabled()
        compose.onNodeWithTag("terminal-paste-input").performTextInput("printf 'hi'")
        compose.onNodeWithTag("terminal-paste-confirm").assertIsEnabled().performClick()
        compose.runOnIdle {
            // No carriage return is added: a paste is input, not a submission.
            assertEquals(listOf("printf 'hi'"), pasted)
            assertEquals(0, dismissed)
        }
    }

    private fun line(text: String, wrapped: Boolean = false) =
        TerminalSnapshotLine(listOf(TerminalRun(text, TerminalStyle())), wrapped)

    // -------------------------------------------------- startup deadline --

    @Test
    fun `a timed-out terminal says so and offers the retry that re-creates it`() {
        // The state the view model reports 15 s after a `terminal:create` the hub
        // never answered: the app's sentence (not the web's English literal) and
        // the existing Retry, which re-creates the terminal on the same socket
        // (TerminalViewModelTest) — reachable here, as the session is still active.
        var retries = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalBanners(
                    state = TerminalUiState(
                        status = TerminalStatus.Error(TERMINAL_STARTUP_TIMEOUT_MESSAGE),
                        session = TerminalSessionUi(loaded = true, active = true),
                        snapshot = TerminalEmulator().snapshot(),
                        fontSizeSp = 13,
                    ),
                    onRetry = { retries += 1 },
                )
            }
        }
        compose.onNodeWithText("Terminal startup timed out.").assertExists()
        compose.onNodeWithText("Retry").performClick()
        compose.runOnIdle { assertEquals(1, retries) }
    }

    @Test
    fun `only the app's own deadline sentence is translated`() {
        // Hub and transport sentences stay exactly as they arrived (web parity);
        // the one state the app words itself is read in the app's language.
        assertEquals("Zeitüberschreitung.", terminalErrorText(TERMINAL_STARTUP_TIMEOUT_MESSAGE, "Zeitüberschreitung."))
        assertEquals("session inactive", terminalErrorText("session inactive", "Zeitüberschreitung."))
        assertEquals("Disconnected: ping timeout", terminalErrorText("Disconnected: ping timeout", "Zeitüberschreitung."))
    }

    // ------------------------------------------------------ terminal links --

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun `a terminal address opens where it points`() {
        // Web `WebLinksAddon`: output is not dead text — an address opens.
        val url = "https://example.test/build/42"
        val text = "built: $url"
        var opened: String? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalUriHandler provides openedInto { opened = it }) {
                    TerminalGrid(
                        state = gridState(listOf(line(text))),
                        onGridMeasured = { _, _ -> },
                        linksEnabled = true,
                    )
                }
            }
        }
        compose.onNodeWithText(text)
            .performFirstLinkClick { (it.item as? LinkAnnotation.Clickable)?.tag == "terminal-url:$url" }
        compose.runOnIdle { assertEquals(url, opened) }
    }

    @OptIn(ExperimentalTestApi::class)
    @Test
    fun `a long soft-wrapped-off line still opens the address at the tapped character`() {
        // `TerminalLineText` lays one line out with softWrap = false and clips it
        // at the viewport: the address runs off the right edge, and what is
        // visible of it must be the hit region for the whole address.
        val url = "https://example.test/" + "segment/".repeat(24)
        val text = "GET $url"
        var opened: String? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalUriHandler provides openedInto { opened = it }) {
                    TerminalGrid(
                        state = gridState(listOf(line(text))),
                        onGridMeasured = { _, _ -> },
                        linksEnabled = true,
                    )
                }
            }
        }
        val node = compose.onNodeWithText(text)
        val layouts = mutableListOf<TextLayoutResult>()
        compose.runOnIdle {
            node.fetchSemanticsNode().config[SemanticsActions.GetTextLayoutResult].action?.invoke(layouts)
        }
        compose.waitForIdle()
        val addressStart = layouts.first().getBoundingBox(text.indexOf(url))
        assertTrue(addressStart.left >= 0f, "the address starts left of the line")
        node.performTouchInput { click(Offset(addressStart.left + 1f, addressStart.center.y)) }
        compose.runOnIdle { assertEquals(url, opened) }
    }

    private fun gridState(lines: List<TerminalSnapshotLine>) = TerminalUiState(
        status = TerminalStatus.Connected,
        session = TerminalSessionUi(loaded = true, active = true),
        snapshot = TerminalEmulator().snapshot().copy(lines = lines),
        fontSizeSp = 13,
    )

    private fun openedInto(onOpen: (String) -> Unit) = object : UriHandler {
        override fun openUri(uri: String) = onOpen(uri)
    }

    private fun View.terminalKeyboard(): TerminalKeyboardField? {
        if (this is TerminalKeyboardField) return this
        if (this is ViewGroup) {
            for (i in 0 until childCount) getChildAt(i).terminalKeyboard()?.let { return it }
        }
        return null
    }
}
