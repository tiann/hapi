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
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.TeamRosterModel
import app.hapi.protocol.chat.toTeamRosterModel
import app.hapi.protocol.wire.TeamMember
import app.hapi.protocol.wire.TeamMessage
import app.hapi.protocol.wire.TeamState
import app.hapi.protocol.wire.TeamTask
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The roster panel's layout contract, as asked on its pull request: the
 * expanded body is bounded and scrolls, so a large team never takes the
 * transcript's height and its last entries stay reachable; the header stays
 * visible above it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h640dp-xxhdpi")
class TeamRosterPanelTest {
    @get:Rule val compose = createComposeRule()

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

    /** Mirrors ChatScreen: the panel is measured first, the transcript takes the weight that is left. */
    private fun setScreen(roster: TeamRosterModel) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Column(modifier = Modifier.fillMaxSize()) {
                        TeamRosterPanel(roster = roster, modifier = Modifier.fillMaxWidth())
                        Box(modifier = Modifier.weight(1f).fillMaxWidth().testTag("transcript")) {
                            Text("transcript")
                        }
                    }
                }
            }
        }
    }

    private fun open() {
        compose.onNodeWithText("Team: crew").performClick()
        compose.waitForIdle()
    }

    private fun bounds(tag: String): DpRect = compose.onNodeWithTag(tag).getBoundsInRoot()
    private fun h(rect: DpRect): Dp = rect.bottom - rect.top

    @Test
    fun `a large roster leaves the transcript most of the screen and scrolls to its last entry`() {
        setScreen(hugeRoster)
        compose.waitForIdle()
        val closedTranscript = h(bounds("transcript"))

        open()
        val bodyHeight = h(bounds("team-roster-body"))
        val transcriptHeight = h(bounds("transcript"))
        // The screen is 640dp tall; the body is capped at half of it.
        assertTrue(bodyHeight <= 330.dp, "the expanded body is capped at half the screen: $bodyHeight")
        assertTrue(bodyHeight >= 300.dp, "a roster this tall fills its cap rather than being clipped: $bodyHeight")
        assertTrue(transcriptHeight > 260.dp, "the transcript keeps well over a third of the screen: $transcriptHeight")
        assertTrue(transcriptHeight < closedTranscript, "expanding takes height from the transcript, as collapsing gives it back")

        // The last message is composed far below the cap; scrolling reaches it.
        compose.onNodeWithText("Status update number 5 from the field", substring = true)
            .performScrollTo()
            .assertIsDisplayed()
        // …and the header never scrolled away with it; the body kept its size.
        compose.onNodeWithText("Team: crew").assertIsDisplayed()
        assertEquals(bodyHeight, h(bounds("team-roster-body")), "scrolling does not resize the body")
    }

    @Test
    fun `a small roster is not stretched to the cap`() {
        val small = TeamState(
            teamName = "crew",
            members = listOf(TeamMember(name = "a"), TeamMember(name = "b")),
        ).toTeamRosterModel()
        setScreen(small)
        open()
        val bodyHeight = h(bounds("team-roster-body"))
        assertTrue(bodyHeight < 120.dp, "a two-member roster stays as short as its content: $bodyHeight")
    }
}
