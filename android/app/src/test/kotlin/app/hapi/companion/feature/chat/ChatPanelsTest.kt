package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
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
import app.hapi.protocol.chat.SessionSubagentState
import app.hapi.protocol.chat.TeamRosterModel
import app.hapi.protocol.chat.toTeamRosterModel
import app.hapi.protocol.wire.TeamMember
import app.hapi.protocol.wire.TeamMessage
import app.hapi.protocol.wire.TeamState
import app.hapi.protocol.wire.TeamTask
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
 * A team session shows both chat panels at once (its members are spawned
 * through the Agent tool, so the status panel lists them as subagents).
 * ChatScreen measures the panels before its weighted transcript, so their
 * expanded bodies share one height budget: on a 640dp screen each body alone
 * is capped at half the screen (320dp), and the two together must still leave
 * the transcript most of the screen.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h640dp-xxhdpi")
class ChatPanelsTest {
    @get:Rule val compose = createComposeRule()

    /** Status far taller than any phone screen: 30 todos with long text, plus subagents. */
    private val bigStatus = SessionStatusData(
        tasks = (1..30).map {
            TodoItem(content = "Todo item number $it that is long enough to wrap on a phone", status = "in_progress")
        },
        subagents = (1..6).map {
            SessionStatusSubagent(
                id = "agent-$it",
                title = "member-$it doing a long running exploration of the codebase",
                state = SessionSubagentState.RUNNING,
                startedAt = 1_000L,
            )
        },
    )

    /** A team far taller than any phone screen: 40 tasks with long titles, plus messages. */
    private val hugeRoster = TeamState(
        teamName = "crew",
        description = "A rather long description of what this team is supposed to be doing together.",
        members = (1..12).map { TeamMember(name = "member-$it", agentType = "general-purpose", status = "active") },
        tasks = (1..40).map {
            TeamTask(
                id = "t$it",
                title = "Task number $it with a long title that wraps onto a second line on a phone",
                status = "in_progress",
                owner = "member-1",
            )
        },
        messages = (1..5).map { TeamMessage(from = "member-$it", to = "all", summary = "Status update number $it from the field") },
    ).toTeamRosterModel()

    /** Mirrors ChatScreen's column: the panels, then the weighted transcript. */
    private fun setScreen(status: SessionStatusData?, roster: TeamRosterModel?) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Column(modifier = Modifier.fillMaxSize()) {
                        ChatPanels(status = status, roster = roster)
                        Box(modifier = Modifier.weight(1f).fillMaxWidth().testTag("transcript")) {
                            Text("transcript")
                        }
                    }
                }
            }
        }
    }

    private fun height(tag: String): Dp = compose.onNodeWithTag(tag).getBoundsInRoot().let { it.bottom - it.top }

    /** Alone on a 640dp screen an expanded body is capped at half the screen (less than 24rem). */
    private val soloCap = 320.dp

    @Test
    fun `both panels expanded leave the transcript most of the screen`() {
        setScreen(bigStatus, hugeRoster)
        compose.waitForIdle()
        val closed = height("transcript")

        compose.onNodeWithText("Session status").performClick()
        compose.waitForIdle()
        val afterStatus = height("transcript")
        assertEquals(soloCap, height("session-status-body"), "alone, the status body has the whole budget")

        compose.onNodeWithText("Team: crew").performClick()
        compose.waitForIdle()
        val afterBoth = height("transcript")
        assertEquals(soloCap / 2, height("session-status-body"), "with both expanded the status body gets half the budget")
        assertEquals(soloCap / 2, height("team-roster-body"), "with both expanded the roster body gets half the budget")

        assertTrue(afterStatus < closed, "expanding the status panel takes height from the transcript")
        assertTrue(
            afterBoth > 120.dp,
            "with both panels expanded the transcript is squeezed to $afterBoth on a 640dp screen " +
                "(collapsed $closed, after the status panel alone $afterStatus)",
        )
    }

    @Test
    fun `one expanded panel keeps the whole budget while the other stays collapsed`() {
        setScreen(bigStatus, hugeRoster)
        compose.waitForIdle()
        val closed = height("transcript")
        // The expanded body takes its whole cap; the divider adds 1dp.
        val alone = soloCap + 1.dp

        compose.onNodeWithText("Team: crew").performClick()
        compose.waitForIdle()
        assertEquals(soloCap, height("team-roster-body"), "the roster alone keeps the whole budget")
        assertEquals(alone, closed - height("transcript"))
        compose.onNodeWithText("Team: crew").performClick()
        compose.waitForIdle()
        assertEquals(closed, height("transcript"), "collapsing gives the height back")

        compose.onNodeWithText("Session status").performClick()
        compose.waitForIdle()
        assertEquals(soloCap, height("session-status-body"), "the status panel alone keeps the whole budget")
        assertEquals(alone, closed - height("transcript"))
    }
}
