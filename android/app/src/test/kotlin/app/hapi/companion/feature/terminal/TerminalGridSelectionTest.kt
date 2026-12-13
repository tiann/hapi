package app.hapi.companion.feature.terminal

import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.text.TextLayoutResult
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
 * P6v: selecting on the grid itself. A long press puts an anchor down, the drag extends it — across
 * rows, and across a folded (wrapped) row without a line break — the strip above the grid copies the
 * span, and the screen's draft actions quote the very state the grid wrote.
 *
 * The gesture claims the pointer only after the long press fires: a drag that starts as a scroll stays
 * a scroll (last test here), and a tap on an address still opens it (`TerminalScreenInputTest`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp")
class TerminalGridSelectionTest {
    @get:Rule val compose = createComposeRule()

    private fun line(text: String, wrapped: Boolean = false) =
        TerminalSnapshotLine(listOf(TerminalRun(text, TerminalStyle())), wrapped)

    private fun mount(vararg lines: TerminalSnapshotLine, selection: TerminalSelectionState? = null) {
        val snapshot = TerminalEmulator().snapshot().copy(lines = lines.toList())
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                TerminalGrid(
                    state = TerminalUiState(
                        status = TerminalStatus.Connected,
                        session = TerminalSessionUi(loaded = true, active = true),
                        snapshot = snapshot,
                        fontSizeSp = 13,
                    ),
                    onGridMeasured = { _, _ -> },
                    copyActions = true,
                    selection = selection,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        compose.waitForIdle()
    }

    /**
     * A point of character [index] of [text], in that line's own node coordinates: its middle, or the
     * cell just past its right edge ([pastEnd]) — the column a selection that includes the character
     * ends on, since a column is the cell under the pointer.
     */
    private fun cellCenter(text: String, index: Int, pastEnd: Boolean = false): Offset {
        val layouts = mutableListOf<TextLayoutResult>()
        compose.onNodeWithText(text).fetchSemanticsNode()
            .config[SemanticsActions.GetTextLayoutResult].action?.invoke(layouts)
        compose.waitForIdle()
        val box = layouts.first().getBoundingBox(index)
        return Offset(if (pastEnd) box.right + 1f else box.center.x, box.center.y)
    }

    private fun nodeTopLeft(text: String): Offset =
        compose.onNodeWithText(text).fetchSemanticsNode().boundsInRoot.topLeft

    /** Press and hold on one line, then drag to a cell of another line. */
    private fun pressAndDrag(
        fromText: String,
        fromIndex: Int,
        toText: String,
        toIndex: Int,
        toPastEnd: Boolean = false,
    ) {
        val start = cellCenter(fromText, fromIndex)
        val target = cellCenter(toText, toIndex, toPastEnd) + (nodeTopLeft(toText) - nodeTopLeft(fromText))
        compose.onNodeWithText(fromText).performTouchInput {
            down(start)
            advanceEventTime(1_000)
            moveTo(target)
            up()
        }
        compose.waitForIdle()
    }

    private fun clipText(): String? =
        ApplicationProvider.getApplicationContext<Context>()
            .getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.text?.toString()

    @Test
    fun `a long press and a drag across rows selects, and the strip copies the whole span`() {
        mount(line("alpha"), line("beta"))
        pressAndDrag("alpha", 2, "beta", 2)
        compose.onNodeWithTag("terminal-copy-selection").assertIsDisplayed()
        compose.onNodeWithTag("terminal-copy-selection").performClick()
        compose.waitForIdle()
        assertEquals("pha\nbe", clipText())
    }

    @Test
    fun `a selection over a folded row copies one line, and clearing lets the grid follow again`() {
        // "hello wor" + "ld" is the shell's own wrap: the copied text has no break in it.
        mount(line("hello wor"), line("ld", wrapped = true), line("next"))
        pressAndDrag("hello wor", 6, "ld", 1, toPastEnd = true)
        compose.onNodeWithTag("terminal-copy-selection").performClick()
        compose.waitForIdle()
        assertEquals("world", clipText())
        compose.onNodeWithTag("terminal-selection-clear").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-copy-selection").assertDoesNotExist()
    }

    @Test
    fun `the screen's selection is what the draft actions quote`() {
        val selection = TerminalSelectionState()
        mount(line("left middle right"), selection = selection)
        pressAndDrag("left middle right", 5, "left middle right", 11)
        // The grid wrote into the very state the screen's draft actions read, and kept its frame.
        assertEquals("middle", selection.text())
        assertTrue(selection.frame != null, "a held selection keeps the frame it began on")
    }

    @Test
    fun `a drag that starts as one never selects — the grid keeps its scroll`() {
        val rows = (1..60).map { line("row-%02d".format(it)) }
        mount(*rows.toTypedArray())
        compose.onNodeWithTag("terminal-grid").performTouchInput {
            down(Offset(x = 20f, y = 400f))
            advanceEventTime(50)
            moveTo(Offset(x = 20f, y = 100f))
            up()
        }
        compose.waitForIdle()
        compose.onNodeWithTag("terminal-copy-selection").assertDoesNotExist()
        assertNull(clipText())
    }
}