package app.hapi.companion.feature.terminal

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The terminal grid's copy entry: the web selects text on an xterm canvas, a
 * grid of rows can only be read, so the app offers "copy what is on screen" and
 * "copy the whole buffer" (plus a [androidx.compose.foundation.text.selection.SelectionContainer]
 * per line for a selection inside one row). Everything reads the frozen
 * snapshot, so output arriving mid-copy cannot move what was taken.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp")
class TerminalCopyActionsTest {
    @get:Rule val compose = createComposeRule()

    // ------------------------------------------------------- the text chosen --

    private fun snapshot(vararg lines: Pair<String, Boolean>) = TerminalEmulator().snapshot().copy(
        lines = lines.map { (text, wrapped) ->
            TerminalSnapshotLine(runs = listOf(TerminalRun(text, TerminalStyle())), isWrapped = wrapped)
        },
    )

    @Test
    fun `the buffer is every logical line as the reader sees it`() {
        val frame = snapshot("hello" to false, "world" to false)
        assertEquals("hello\nworld", terminalCopyText(frame, TerminalCopyTarget.BUFFER, 0, 1))
    }

    @Test
    fun `a wrap boundary is not a newline`() {
        val frame = snapshot("hello wor" to false, "ld" to true, "next" to false)
        assertEquals("hello world\nnext", terminalCopyText(frame, TerminalCopyTarget.BUFFER, 0, 2))
        assertEquals("hello world\nnext", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, 0, 2))
    }

    @Test
    fun `the visible window is widened to the whole lines it cuts through`() {
        // Only the continuation row is on screen: half a line is not something to paste anywhere.
        val frame = snapshot("hello wor" to false, "ld" to true, "next" to false, "after" to false)
        assertEquals("hello world", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, 1, 1))
        assertEquals("hello world\nnext", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, 1, 2))
        assertEquals("next\nafter", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, 2, 3))
        // A range outside the buffer is clamped, not extended past it.
        assertEquals("after", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, 3, 99))
        assertEquals("hello world", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, -4, 1))
    }

    @Test
    fun `trailing blanks are dropped and an empty frame copies nothing`() {
        val frame = snapshot("one" to false, "" to false, "   " to false)
        assertEquals("one", terminalCopyText(frame, TerminalCopyTarget.BUFFER, 0, 2))
        assertEquals("one", terminalCopyText(frame, TerminalCopyTarget.VISIBLE, 0, 2))
        assertNull(terminalCopyText(snapshot("" to false, "  " to false), TerminalCopyTarget.BUFFER, 0, 1))
        assertNull(terminalCopyText(TerminalEmulator().snapshot().copy(lines = emptyList()), TerminalCopyTarget.VISIBLE, 0, 0))
    }

    // ------------------------------------------------------- the buttons --

    private fun mount(vararg lines: Pair<String, Boolean>) {
        val frame = snapshot(*lines)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalGrid(
                    state = TerminalUiState(
                        status = TerminalStatus.Connected,
                        session = TerminalSessionUi(loaded = true, active = true),
                        snapshot = frame,
                        fontSizeSp = 13,
                    ),
                    onGridMeasured = { _, _ -> },
                    copyActions = true,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        compose.waitForIdle()
    }

    private fun clipboard(): ClipboardManager =
        ApplicationProvider.getApplicationContext<Context>().getSystemService(ClipboardManager::class.java)

    private fun clipText(): String? = clipboard().primaryClip?.getItemAt(0)?.text?.toString()

    @Test
    fun `the copy buttons write the frozen frame to the clipboard`() {
        mount("alpha" to false, "beta" to false)
        compose.onNodeWithText("alpha").assertIsDisplayed()

        compose.onNodeWithTag("terminal-copy-buffer").performClick()
        compose.waitForIdle()
        assertEquals("alpha\nbeta", clipText())

        compose.onNodeWithTag("terminal-copy-visible").performClick()
        compose.waitForIdle()
        assertEquals("alpha\nbeta", clipText())
    }

    @Test
    fun `the grid itself offers the copy entry, and no selection strip until there is one`() {
        mount("alpha" to false, "beta" to false)
        compose.onNodeWithTag("terminal-copy-visible").assertIsDisplayed()
        compose.onNodeWithTag("terminal-copy-buffer").assertIsDisplayed()
        // P6v: the selection is the grid's own (long press + drag), so its strip appears only once
        // a span is held — there is no per-line container any more.
        compose.onNodeWithTag("terminal-copy-selection").assertDoesNotExist()
        compose.onNodeWithTag("terminal-selection-clear").assertDoesNotExist()
        assertEquals(0, compose.onAllNodesWithTag("terminal-line-selectable", useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    @Test
    fun `the grid still follows the tail with the copy row above it`() {
        // The row is a fixed strip over the grid, so follow-the-tail (atBottom) has to survive it:
        // a terminal that opened on its first line would be reading a log backwards.
        val lines = (1..200).map { index -> "line-%03d".format(index) to false }
        mount(*lines.toTypedArray())
        compose.onNodeWithText("line-200").assertIsDisplayed()
    }

    @Test
    fun `the grid still measures its columns and rows with the copy row above it`() {
        val measured = mutableListOf<String>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalGrid(
                    state = TerminalUiState(
                        status = TerminalStatus.Connected,
                        session = TerminalSessionUi(loaded = true, active = true),
                        snapshot = snapshot("alpha" to false, "beta" to false),
                        fontSizeSp = 13,
                    ),
                    onGridMeasured = { cols, rows -> measured += "$cols:$rows" },
                    copyActions = true,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        compose.waitForIdle()
        assertTrue(measured.isNotEmpty(), "the grid reports the geometry the PTY is resized to")
        val (cols, rows) = measured.last().split(':').map { it.toInt() }
        assertTrue(cols > 0 && rows > 0, "a grid that measured $cols x $rows cannot hold a terminal")
    }

    @Test
    fun `a grid without the copy row (a still-loading panel) has no such buttons`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalGrid(
                    state = TerminalUiState(
                        status = TerminalStatus.Connected,
                        session = TerminalSessionUi(loaded = true, active = true),
                        snapshot = snapshot("alpha" to false),
                        fontSizeSp = 13,
                    ),
                    onGridMeasured = { _, _ -> },
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-copy-visible").assertDoesNotExist()
        compose.onNodeWithTag("terminal-copy-buffer").assertDoesNotExist()
    }
}
