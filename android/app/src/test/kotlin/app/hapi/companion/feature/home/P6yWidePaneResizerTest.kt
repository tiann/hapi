package app.hapi.companion.feature.home

import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.requestFocus
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6y A: the pane handles answer the keyboard, as the web's `tabIndex: 0` window
 * splitter does (`useSidebarResize`'s `onKeyDown`): arrows nudge the rail 16dp,
 * Shift 64dp, Home/End go to the ends of its range — and only while the handle
 * *is* the focused node, so a press that lands in the rail is the rail's.
 *
 * What Compose 1.8.1 can promise here is one press at a time, which is why the
 * two halves are pinned separately: Android's own focus search carries the
 * keyboard in the direction an unhandled arrow points, so the press that carries
 * focus from a rail row onto the handle beside it resizes nothing, and the press
 * after that is a press on the handle (a DOM separator is not in that path, but
 * a Compose focus target is; there is no Tab-only focus target to ask for).
 *
 * The drag half of the handles (width, clamping, a gesture written once) stays in
 * `WideTwoPaneLayoutTest`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w960dp-h600dp-xxhdpi")
@OptIn(ExperimentalTestApi::class)
class P6yWidePaneResizerTest {

    @get:Rule
    val composeRule = createComposeRule()

    /** A row of the session list beside the handle: the focus the handle must not take keys from. */
    private val sidebarRowTag = "sidebar-row"

    private fun scaffold(widths: WidePaneWidthsState, screenWidthDp: Int = 1280, panel: Boolean = false) {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = screenWidthDp,
                    sidebar = { Box(Modifier.fillMaxSize().testTag(sidebarRowTag).focusable()) },
                    panel = if (panel) ({ Box(Modifier.fillMaxSize()) }) else null,
                    content = { modifier -> Box(modifier.fillMaxSize()) },
                    widths = widths,
                )
            }
        }
    }

    // ------------------------------------------------------------ key map --

    @Test
    fun `the arrow keys nudge the rail the way the web splitter does`() {
        assertEquals(376, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.DirectionRight))
        assertEquals(344, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.DirectionLeft))
        // Up and Down are the same nudge, for keyboards whose arrow block sits that way.
        assertEquals(376, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.DirectionDown))
        assertEquals(344, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.DirectionUp))
        // The coarse step, for crossing a wide split in a few presses.
        assertEquals(424, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.DirectionRight, shiftPressed = true))
        assertEquals(296, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.DirectionLeft, shiftPressed = true))
        assertEquals(WIDE_PANE_RESIZE_LARGE_STEP_DP, WIDE_PANE_RESIZE_STEP_DP * 4)
        // Home and End: the ends of the rail's own range.
        assertEquals(WIDE_SIDEBAR_RESIZE_MIN_DP, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.MoveHome))
        assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.MoveEnd))
        // A nudge past an end is the end, not a width outside the range.
        assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widePaneWidthForKey(WidePaneSide.SIDEBAR, 600, Key.DirectionRight))
        assertEquals(WIDE_SIDEBAR_RESIZE_MIN_DP, widePaneWidthForKey(WidePaneSide.SIDEBAR, 280, Key.DirectionLeft))
        // Any other key is not the handle's: Tab, Enter and letters keep doing what they did.
        assertNull(widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.Tab))
        assertNull(widePaneWidthForKey(WidePaneSide.SIDEBAR, 360, Key.Enter))
    }

    @Test
    fun `the files panel's handle moves against the rail it grows`() {
        // The panel sits right of its handle, so moving the handle left grows it (as the drag does).
        assertEquals(436, widePaneWidthForKey(WidePaneSide.FILES_PANEL, 420, Key.DirectionLeft))
        assertEquals(404, widePaneWidthForKey(WidePaneSide.FILES_PANEL, 420, Key.DirectionRight))
        assertEquals(484, widePaneWidthForKey(WidePaneSide.FILES_PANEL, 420, Key.DirectionLeft, shiftPressed = true))
        assertEquals(WIDE_FILES_PANEL_RESIZE_MIN_DP, widePaneWidthForKey(WidePaneSide.FILES_PANEL, 420, Key.MoveHome))
        assertEquals(WIDE_FILES_PANEL_RESIZE_MAX_DP, widePaneWidthForKey(WidePaneSide.FILES_PANEL, 420, Key.MoveEnd))
    }

    @Test
    fun `the handle draws its outline while it is in hand`() {
        assertFalse(widePaneResizerOutlined(focused = false, dragging = false), "an untouched handle is the hairline")
        assertTrue(widePaneResizerOutlined(focused = true, dragging = false), "the keyboard is on it")
        assertTrue(widePaneResizerOutlined(focused = false, dragging = true), "the finger is on it")
    }

    // --------------------------------------------------------- focus + keys --

    @Test
    fun `tab reaches the handle and an arrow key there moves its rail`() {
        val persisted = mutableListOf<Pair<WidePaneSide, Int>>()
        val widths = WidePaneWidthsState(onPersist = { side, widthDp -> persisted += side to widthDp })
        scaffold(widths)

        // The handle is in the ordinary Tab order, right after the rail it divides.
        composeRule.onNodeWithTag(sidebarRowTag).requestFocus()
        composeRule.onNodeWithTag(sidebarRowTag).assertIsFocused()
        composeRule.onNodeWithTag(sidebarRowTag).performKeyInput { pressKey(Key.Tab) }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).assertIsFocused()

        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performKeyInput { pressKey(Key.DirectionRight) }
        composeRule.runOnIdle { assertEquals(360 + WIDE_PANE_RESIZE_STEP_DP, widths.sidebarWidthDp) }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_TAG).assertWidthIsEqualTo((360 + WIDE_PANE_RESIZE_STEP_DP).dp)
        assertEquals(
            listOf(WidePaneSide.SIDEBAR to 376),
            persisted,
            "a key press is a finished gesture: the width is kept at once",
        )

        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performKeyInput { pressKey(Key.DirectionLeft) }
        composeRule.runOnIdle { assertEquals(360, widths.sidebarWidthDp) }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performKeyInput { pressKey(Key.MoveEnd) }
        composeRule.runOnIdle { assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widths.sidebarWidthDp) }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_TAG).assertWidthIsEqualTo(WIDE_SIDEBAR_RESIZE_MAX_DP.dp)
    }

    @Test
    fun `a press in the rail is the rail's, and never a resize`() {
        val widths = WidePaneWidthsState()
        scaffold(widths)

        // The list beside the handle keeps its arrow keys: the handle answers only its own presses, so a press
        // that lands in the rail while the rail holds the keyboard moves no rail.
        composeRule.onNodeWithTag(sidebarRowTag).requestFocus()
        composeRule.waitForIdle()
        composeRule.onNodeWithTag(sidebarRowTag).assertIsFocused()
        composeRule.onNodeWithTag(sidebarRowTag).performKeyInput { pressKey(Key.DirectionRight) }
        composeRule.runOnIdle { assertNull(widths.sidebarWidthDp, "a press in the rail resizes nothing") }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_TAG).assertWidthIsEqualTo(360.dp)
    }

    @Test
    fun `the arrows are the handle's once the keyboard has reached it, as Tab is`() {
        // Android's own focus search carries the keyboard in the direction an unhandled arrow points (the
        // platform's d-pad navigation — a focusable handle beside the rail is in that path, as any focusable
        // node is; a web separator is not, because DOM focus never moves on arrows). So the press after that
        // one finds the handle focused, and then it is the handle's to answer: the rail moves and the outline
        // says which rail is in hand. The rail's *own* presses stay the rail's — see the test above.
        val widths = WidePaneWidthsState()
        scaffold(widths)
        composeRule.onNodeWithTag(sidebarRowTag).requestFocus()
        composeRule.waitForIdle()

        // The first press moves the keyboard's focus onto the handle beside it; nothing is resized by it.
        composeRule.onNodeWithTag(sidebarRowTag).performKeyInput { pressKey(Key.DirectionRight) }
        composeRule.runOnIdle { assertNull(widths.sidebarWidthDp, "the press that moves focus is not a resize") }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).assertIsFocused()

        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performKeyInput { pressKey(Key.DirectionRight) }
        composeRule.runOnIdle { assertEquals(360 + WIDE_PANE_RESIZE_STEP_DP, widths.sidebarWidthDp) }
    }

    @Test
    fun `the files panel's handle is the second stop, and its keys move that rail`() {
        val widths = WidePaneWidthsState()
        scaffold(widths, screenWidthDp = 1600, panel = true)

        composeRule.onNodeWithTag(WIDE_FILES_PANEL_RESIZER_TAG).requestFocus()
        composeRule.onNodeWithTag(WIDE_FILES_PANEL_RESIZER_TAG).assertIsFocused()
        // Left is the way the panel grows: the handle moves away from the rail it widens.
        composeRule.onNodeWithTag(WIDE_FILES_PANEL_RESIZER_TAG).performKeyInput { pressKey(Key.DirectionLeft) }
        composeRule.runOnIdle { assertEquals(420 + WIDE_PANE_RESIZE_STEP_DP, widths.filesPanelWidthDp) }
        // It never moves the sidebar — the rail on the other side of the page is not its own.
        assertNull(widths.sidebarWidthDp)
    }
}
