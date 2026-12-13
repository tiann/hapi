package app.hapi.companion.feature.home

import android.app.Application
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertRangeInfoEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performCustomAccessibilityActionWithLabel
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6h — the wide workspace as a reader meets it: two named panes with a splitter
 * between them that says what it resizes, where the rail stands inside its
 * range, and can be moved without a drag.
 *
 * The web marks the same two things: `<nav aria-label="Sessions">` over the
 * sidebar, and a `role="separator"` handle carrying
 * `aria-valuenow/min/max` plus its own label (`useSidebarResize.ts`). Compose
 * has no separator role, so the handle is a named control with a range and the
 * widen/narrow actions the web gives its arrow keys. Every one of these is
 * semantics only — the horizontal drag still owns the finger, which
 * [WideTwoPaneLayoutTest] keeps pinning.
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w1600dp-h600dp-xxhdpi", application = Application::class)
class WidePaneA11yTest {

    @get:Rule val compose = createComposeRule()

    private fun mount(widths: WidePaneWidthsState = WidePaneWidthsState(), screenWidthDp: Int = 1600) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = screenWidthDp,
                    sidebar = { Box(Modifier.fillMaxSize()) },
                    panel = { Box(Modifier.fillMaxSize()) },
                    content = { modifier -> Box(modifier.fillMaxSize()) },
                    widths = widths,
                )
            }
        }
    }

    @Test
    fun `each column is a pane with a name`() {
        mount()

        compose.onNodeWithTag(WIDE_SIDEBAR_TAG)
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "Sessions"))
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG)
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.PaneTitle, "Files"))
    }

    @Test
    fun `the handle names what it resizes, the rail's range and where the rail stands`() {
        mount()

        compose.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG)
            .assertContentDescriptionEquals("Resize the session list")
            .assertRangeInfoEquals(
                ProgressBarRangeInfo(
                    current = 360f,
                    range = WIDE_SIDEBAR_RESIZE_MIN_DP.toFloat()..WIDE_SIDEBAR_RESIZE_MAX_DP.toFloat(),
                ),
            )
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Width: 360 dp"))

        compose.onNodeWithTag(WIDE_FILES_PANEL_RESIZER_TAG)
            .assertContentDescriptionEquals("Resize the file panel")
            .assertRangeInfoEquals(
                ProgressBarRangeInfo(
                    current = 420f,
                    range = WIDE_FILES_PANEL_RESIZE_MIN_DP.toFloat()..WIDE_FILES_PANEL_RESIZE_MAX_DP.toFloat(),
                ),
            )
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "Width: 420 dp"))
    }

    @Test
    fun `the handle's own actions widen and narrow its rail a step at a time`() {
        val persisted = mutableListOf<Pair<WidePaneSide, Int>>()
        val widths = WidePaneWidthsState(onPersist = { side, widthDp -> persisted += side to widthDp })
        mount(widths)

        compose.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performCustomAccessibilityActionWithLabel("Widen")
        compose.runOnIdle {
            assertEquals(WIDE_SIDEBAR_RESIZE_MIN_DP + 80 + WIDE_PANE_RESIZE_STEP_DP, widths.sidebarWidthDp)
        }
        compose.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performCustomAccessibilityActionWithLabel("Narrow")
        compose.runOnIdle {
            assertEquals(WIDE_SIDEBAR_RESIZE_MIN_DP + 80, widths.sidebarWidthDp)
            assertEquals(
                listOf(
                    WidePaneSide.SIDEBAR to WIDE_SIDEBAR_RESIZE_MIN_DP + 80 + WIDE_PANE_RESIZE_STEP_DP,
                    WidePaneSide.SIDEBAR to WIDE_SIDEBAR_RESIZE_MIN_DP + 80,
                ),
                persisted,
                "an action is a finished move, kept once",
            )
        }
    }

    @Test
    fun `the rail's actions stop at its range`() {
        val widths = WidePaneWidthsState(sidebarWidthDp = WIDE_SIDEBAR_RESIZE_MAX_DP)
        mount(widths)

        compose.onNodeWithTag(WIDE_SIDEBAR_RESIZER_TAG).performCustomAccessibilityActionWithLabel("Widen")
        compose.runOnIdle { assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widths.sidebarWidthDp) }
    }
}
