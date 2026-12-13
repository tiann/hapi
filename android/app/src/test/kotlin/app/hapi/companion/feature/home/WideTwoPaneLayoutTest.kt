package app.hapi.companion.feature.home

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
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

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w960dp-h600dp-xxhdpi")
class WideTwoPaneLayoutTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `breakpoints distinguish phone from tablet wide workspace`() {
        assertFalse(isWideWorkspace(412))
        assertFalse(isWideWorkspace(839))
        assertTrue(isWideWorkspace(840))
        assertTrue(isWideWorkspace(1280))
        assertEquals(320.dp, wideSidebarWidth(960))
        assertEquals(360.dp, wideSidebarWidth(1280))
        assertFalse(isWideFilesPanelAvailable(1199))
        assertTrue(isWideFilesPanelAvailable(1200))
        assertEquals(360.dp, wideFilesPanelWidth(1200))
        assertEquals(420.dp, wideFilesPanelWidth(1440))
    }

    @Test
    fun `empty wide workspace pane renders prompt and launches new session`() {
        var clicked = 0
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideEmptySessionPane(onNewSession = { clicked++ })
            }
        }
        composeRule.onNodeWithTag("wide-empty-session-pane").assertIsDisplayed()
        composeRule.onNodeWithText("Select a session").assertIsDisplayed()
        composeRule.onNodeWithText("New session").performClick()
        assertEquals(1, clicked)
    }

    @Test
    fun `dragging the sidebar separator widens the rail and keeps the width once`() {
        val persisted = mutableListOf<Pair<WidePaneSide, Int>>()
        val widths = WidePaneWidthsState(onPersist = { side, widthDp -> persisted += side to widthDp })
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1280,
                    sidebar = { Box(Modifier.fillMaxSize()) },
                    content = { modifier -> Box(modifier.fillMaxSize()) },
                    widths = widths,
                )
            }
        }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_TAG).assertWidthIsEqualTo(360.dp)

        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performTouchInput {
            down(center)
            moveBy(Offset(60f, 0f))
            moveBy(Offset(60f, 0f))
            up()
        }

        composeRule.runOnIdle {
            val grown = checkNotNull(widths.sidebarWidthDp) { "the handle moved the rail" }
            assertTrue(grown > 360, "the rail followed the finger right: $grown")
            assertEquals(1, persisted.size, "a gesture writes once, when it ends")
            assertEquals(WidePaneSide.SIDEBAR, persisted.single().first)
            assertEquals(grown, persisted.single().second)
        }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_TAG).assertWidthIsEqualTo(widths.sidebarWidthDp!!.dp)
    }

    @Test
    fun `the drag stops at the rail's range and a vertical gesture is left alone`() {
        val widths = WidePaneWidthsState()
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1280,
                    sidebar = { Box(Modifier.fillMaxSize()) },
                    content = { modifier -> Box(modifier.fillMaxSize()) },
                    widths = widths,
                )
            }
        }
        // A vertical swipe belongs to the list beside the handle, not to a resize.
        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performTouchInput {
            down(center)
            moveBy(Offset(0f, 200f))
            up()
        }
        composeRule.runOnIdle { assertNull(widths.sidebarWidthDp, "a vertical drag resizes nothing") }

        composeRule.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performTouchInput {
            down(center)
            moveBy(Offset(400f, 0f))
            moveBy(Offset(400f, 0f))
            up()
        }
        composeRule.runOnIdle {
            assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widths.sidebarWidthDp)
        }
    }

    @Test
    fun `the files panel separator widens the panel as it moves left`() {
        val persisted = mutableListOf<Pair<WidePaneSide, Int>>()
        val widths = WidePaneWidthsState(onPersist = { side, widthDp -> persisted += side to widthDp })
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1600,
                    sidebar = { Box(Modifier.fillMaxSize()) },
                    panel = { Box(Modifier.fillMaxSize()) },
                    content = { modifier -> Box(modifier.fillMaxSize()) },
                    widths = widths,
                )
            }
        }
        composeRule.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertWidthIsEqualTo(420.dp)

        composeRule.onNodeWithTag(WIDE_FILES_PANEL_RESIZER_TAG).performTouchInput {
            down(center)
            moveBy(Offset(-120f, 0f))
            moveBy(Offset(-120f, 0f))
            up()
        }

        composeRule.runOnIdle {
            val grown = checkNotNull(widths.filesPanelWidthDp) { "the panel sits right of its handle" }
            assertTrue(grown > 420, "dragging left widens the trailing rail: $grown")
            assertEquals(listOf(WidePaneSide.FILES_PANEL to grown), persisted)
        }
        composeRule.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertWidthIsEqualTo(widths.filesPanelWidthDp!!.dp)
    }

    @Test
    fun `a width kept from a wider window is clamped back at the breakpoint`() {
        val widths = WidePaneWidthsState(sidebarWidthDp = WIDE_SIDEBAR_RESIZE_MAX_DP, filesPanelWidthDp = WIDE_FILES_PANEL_RESIZE_MAX_DP)
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = WIDE_WORKSPACE_MIN_WIDTH_DP,
                    sidebar = { Box(Modifier.fillMaxSize()) },
                    panel = { Box(Modifier.fillMaxSize()) },
                    content = { modifier -> Box(modifier.fillMaxSize()) },
                    widths = widths,
                )
            }
        }
        composeRule.onNodeWithTag(WIDE_SIDEBAR_TAG).assertWidthIsEqualTo(WIDE_SIDEBAR_RESIZE_MIN_DP.dp)
        composeRule.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertWidthIsEqualTo(WIDE_FILES_PANEL_RESIZE_MIN_DP.dp)
        // The stored widths are the user's, not the small window's: they come back whole.
        composeRule.runOnIdle {
            assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widths.sidebarWidthDp)
            assertEquals(WIDE_FILES_PANEL_RESIZE_MAX_DP, widths.filesPanelWidthDp)
        }
    }
}
