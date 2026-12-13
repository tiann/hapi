package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.ThreadGoal
import app.hapi.protocol.chat.ThreadGoalStatus
import app.hapi.protocol.wire.TodoItem
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7c: the session-status strip — the floating bar above the thread — opens as a
 * motion, not as a swap.
 *
 * Opening it used to mean `if (expanded) { … }`: the body appeared at full
 * height in a single frame, so the thread under it jumped by a whole panel and
 * the reader's place in it went with it, and every row of the body was composed
 * from nothing (its folds, its scroll, its clock). Now the body is animated open
 * and stays composed while it moves, so the height grows over the gesture and
 * the content keeps its state.
 *
 * The measurement is the body's height across the animation's frames: positive,
 * growing, and only reaching its resting height at the end.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SessionStatusFoldTest {

    @get:Rule val compose = createComposeRule()

    private fun status() = SessionStatusData(
        goal = ThreadGoal(
            threadId = "t1",
            objective = "Ship the pagination fix",
            status = ThreadGoalStatus.ACTIVE,
            timeUsedSeconds = 42.0,
        ),
        tasks = listOf(
            TodoItem(content = "Reproduce the crash", status = "completed"),
            TodoItem(content = "Fix the null check", status = "in_progress"),
        ),
    )

    private fun mount() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface { Box(Modifier.fillMaxSize()) { SessionStatusPanel(status = status()) } }
            }
        }
        compose.waitForIdle()
    }

    /**
     * The whole strip's height. The body's own node is measured at its full height
     * and clipped by the fold, so what moves while it opens is the panel around
     * it — which is exactly what the thread under it gives way to.
     */
    private fun panelHeight(): Int =
        compose.onNodeWithTag("session-status-panel").fetchSemanticsNode().size.height

    @Test
    fun `the body is not there while the strip is closed`() {
        mount()
        compose.onNodeWithText("Session status").assertExists()
        compose.onNodeWithTag("session-status-body").assertDoesNotExist()
    }

    @Test
    fun `opening it grows over the animation, not in one frame`() {
        compose.mainClock.autoAdvance = false
        mount()
        compose.mainClock.advanceTimeByFrame()
        val closed = panelHeight()

        compose.onNodeWithTag("session-status-toggle").performClick()
        // Frame by frame, as the reader sees it: the strip passes through the
        // heights between closed and open instead of arriving at the last one.
        val frames = mutableListOf<Int>()
        repeat(12) {
            compose.mainClock.advanceTimeBy(30)
            frames += panelHeight()
        }
        val settled = frames.last()

        assertTrue(settled > closed, "the strip opens: $closed → $settled")
        assertTrue(frames == frames.sorted(), "it only grows while it opens: $frames")
        val midway = frames.filter { it in (closed + 1) until settled }
        assertTrue(
            midway.size >= 3,
            "the fold is animated, not swapped: $closed → $settled through $frames",
        )
        // And the content is the content it was: every task is drawn.
        compose.onNodeWithText("Reproduce the crash").assertExists()
        compose.onNodeWithText("Fix the null check").assertExists()
    }

    @Test
    fun `a closed strip says it is closed to a reader`() {
        mount()
        compose.onNodeWithTag("session-status-toggle")
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.ToggleableState, androidx.compose.ui.state.ToggleableState.Off))
    }

    @Test
    fun `closing it again leaves the strip as tall as its one line`() {
        // A fold that is re-composed on every status update must keep its own
        // state: this is the height the panel had before it was opened.
        mount()
        val closed = compose.onNodeWithTag("session-status-toggle").fetchSemanticsNode().size.height
        compose.onNodeWithTag("session-status-toggle").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("session-status-toggle").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("session-status-body").assertDoesNotExist()
        assertEquals(closed, compose.onNodeWithTag("session-status-toggle").fetchSemanticsNode().size.height)
    }
}
