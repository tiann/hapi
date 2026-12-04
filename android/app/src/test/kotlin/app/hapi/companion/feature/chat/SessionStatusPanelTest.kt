package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.SessionStatusData
import app.hapi.protocol.chat.SessionStatusSubagent
import app.hapi.protocol.chat.SessionStatusTerminal
import app.hapi.protocol.chat.SessionSubagentState
import app.hapi.protocol.chat.ThreadGoal
import app.hapi.protocol.chat.ThreadGoalStatus
import app.hapi.protocol.wire.TodoItem
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The panel's own contract, as described on its pull request: collapsed by
 * default with nothing ticking, and a single column on phones.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class SessionStatusPanelTest {
    @get:Rule val compose = createComposeRule()

    private val goal = ThreadGoal(threadId = "thread-1", objective = "Ship the status panel", status = ThreadGoalStatus.ACTIVE)
    private val subagent = SessionStatusSubagent(
        id = "agent-1", title = "Explore the reducer", state = SessionSubagentState.RUNNING, startedAt = 1_000L,
    )
    private val terminal = SessionStatusTerminal(id = "bg-1", command = "bun run dev", startedAt = 1_000L)

    /** [reads] counts clock reads; the time itself never matters here. */
    private fun setPanel(status: SessionStatusData, reads: () -> Long) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background) {
                    SessionStatusPanel(status = status, modifier = Modifier.fillMaxWidth(), now = reads)
                }
            }
        }
    }

    private fun open() {
        compose.onNodeWithText("Session status").performClick()
        compose.waitForIdle()
    }

    @Test
    fun `the clock is still while collapsed and starts the moment the panel opens`() {
        var reads = 0
        setPanel(
            SessionStatusData(subagents = listOf(subagent), terminals = listOf(terminal)),
            reads = { reads++; 5_000L },
        )
        compose.mainClock.autoAdvance = true
        compose.onNodeWithText("Session status").assertIsDisplayed()

        compose.mainClock.advanceTimeBy(10_000)
        compose.waitForIdle()
        assertEquals(0, reads, "a collapsed panel has nothing to time")

        open()
        assertTrue(reads > 0, "opening reads the time at once")

        val openedAt = reads
        compose.mainClock.advanceTimeBy(5_000)
        compose.waitForIdle()
        assertTrue(reads > openedAt, "an open panel with live rows reads the time about once a second")

        compose.onNodeWithText("Session status").performClick()
        compose.waitForIdle()
        val closedAt = reads
        compose.mainClock.advanceTimeBy(10_000)
        compose.waitForIdle()
        assertEquals(closedAt, reads, "collapsing stops the clock")
    }

    @Test
    fun `an open panel with nothing left to time does not tick`() {
        var reads = 0
        setPanel(
            SessionStatusData(goal = goal, tasks = listOf(TodoItem(content = "Ship it", status = "completed"))),
            reads = { reads++; 5_000L },
        )
        compose.mainClock.autoAdvance = true
        open()
        val openedAt = reads
        compose.mainClock.advanceTimeBy(10_000)
        compose.waitForIdle()
        assertEquals(openedAt, reads)
    }

    @Test
    fun `on a phone every section spans the panel`() {
        setPanel(
            SessionStatusData(goal = goal, subagents = listOf(subagent), terminals = listOf(terminal)),
            reads = { 0L },
        )
        open()

        val panel = w(bounds("panel"))
        val first = bounds("goal")
        val lone = bounds("terminals")
        // Rows follow one another down the screen, each nearly as wide as the
        // panel (the padding aside) — never squeezed into half of it.
        assertClose(first.left, lone.left, "rows start at the same edge")
        assertClose(first.right, lone.right, "rows end at the same edge")
        assertTrue(w(first) > panel * 0.8f, "the first row spans the panel: ${w(first)} of $panel")
        assertTrue(w(lone) > panel * 0.8f, "a lone row spans the panel: ${w(lone)} of $panel")
    }

    @Test
    @Config(sdk = [35], qualifiers = "en-w1000dp-h915dp-xxhdpi")
    fun `when wide, a lone trailing section keeps to its column`() {
        setPanel(
            SessionStatusData(goal = goal, subagents = listOf(subagent), terminals = listOf(terminal)),
            reads = { 0L },
        )
        open()

        val panel = w(bounds("panel"))
        val first = bounds("goal")
        val second = bounds("subagents")
        val lone = bounds("terminals")
        assertClose(first.top, second.top, "the first two share a row")
        assertClose(w(first), w(second), "…as equal halves")
        assertClose(first.left, lone.left, "the lone section starts the next row in the first column")
        assertClose(w(first), w(lone), "…and keeps the column's width")
        assertTrue(w(lone) < panel * 0.6f, "a column is about half the panel: ${w(lone)} of $panel")
    }

    private fun bounds(kind: String) = compose.onNodeWithTag("session-status-$kind").getBoundsInRoot()
    private fun w(rect: androidx.compose.ui.unit.DpRect) = rect.right - rect.left

    /** Layout rounds to pixels; a difference under 1dp is the same edge. */
    private fun assertClose(expected: Dp, actual: Dp, message: String? = null) {
        assertTrue(kotlin.math.abs(expected.value - actual.value) < 1f, "$message: expected $expected, got $actual")
    }
}
