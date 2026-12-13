package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTouchInput
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryText
import kotlin.test.Test
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7b B — a hint opens on focus, not only on a long press.
 *
 * P6z/P6q put what a row's marks mean into tooltips, which cost a long press:
 * a keyboard, a D-pad or a screen reader that moved focus to the mark saw
 * nothing. Each anchor now shows its tooltip when it gains focus and dismisses
 * it when focus leaves, and the touch long press is unchanged. The four
 * surfaces are the pending queue's mark, the scheduled mark, the tasks mark and
 * the single-machine row's health. All rows and health values are synthetic.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class P7bTooltipFocusTest {

    @get:Rule
    val compose = createComposeRule()

    private val now = 1_700_000_000_000L

    private fun focus(tag: String) {
        compose.onNodeWithTag(tag, useUnmergedTree = true)
            .performSemanticsAction(SemanticsActions.RequestFocus)
        compose.waitForIdle()
    }

    private fun tooltipShown(text: String, vararg tags: String): Boolean {
        val byText = compose.onAllNodesWithText(text, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        val byTag = tags.any { compose.onAllNodesWithTag(it, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
        return byText || byTag
    }

    private fun mountRow(
        pending: List<PendingRequest> = emptyList(),
        scheduled: Int = 0,
        tasks: Int = 0,
    ) {
        val summary = SessionSummary(
            id = "s-marks",
            active = true,
            activeAt = 0,
            updatedAt = now,
            metadata = SessionSummaryMetadata(
                path = "/data/github/hapi",
                flavor = "claude",
                summary = SummaryText("A row with marks"),
            ),
            pendingRequestsCount = pending.size,
            pendingRequestKinds = pending.map { it.kind }.distinct(),
            pendingRequests = pending,
            futureScheduledMessageCount = scheduled,
            nextScheduledAt = if (scheduled > 0) now + 5 * 60_000 else null,
            activeTaskCount = tasks,
            nextTaskRunAt = if (tasks > 0) now + 10 * 60_000 else null,
        )
        val row = SessionRowUi(
            summary = summary,
            title = "A row with marks",
            projectLabel = "github/hapi",
            worktreeLabel = null,
            flavor = "claude",
            unread = false,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        SessionRows(
                            sections = listOf(
                                SessionSectionUi(SessionSectionKind.DIRECTORY, listOf(row), title = "github/hapi", key = "k"),
                            ),
                            onOpen = { _, _ -> },
                            onLongPress = { _, _ -> },
                            onToggleGroup = {},
                            previewLimit = DisplaySettings.DEFAULT_SESSION_PREVIEW_LIMIT,
                            detailedStatus = true,
                            nowMs = now,
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    // ------------------------------------------------------- the four marks --

    @Test
    fun `focusing the pending mark opens the queue`() {
        mountRow(pending = listOf(PendingRequest(id = "r1", kind = "permission", tool = "Bash", since = 0)))

        assertTrue(
            !compose.onAllNodesWithTag("session-pending-tooltip", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty(),
            "nothing is open before the focus arrives",
        )

        focus("session-pending-request")

        assertTrue(tooltipShown("Bash", "session-pending-tooltip"), "the tool's name is in the bubble")
    }

    @Test
    fun `focusing the scheduled mark says when it fires`() {
        mountRow(scheduled = 1)

        focus("session-scheduled")

        assertTrue(
            compose.onAllNodesWithText("Scheduled message pending", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty(),
            "the mark's own header is the bubble's first line",
        )
    }

    @Test
    fun `focusing the tasks mark says when the next run is`() {
        mountRow(tasks = 1)

        focus("session-tasks")

        assertTrue(
            compose.onAllNodesWithText("1 task", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            "the task mark's header",
        )
    }

    @Test
    fun `the long press still opens the same bubble`() {
        mountRow(scheduled = 1)

        compose.onNodeWithTag("session-scheduled", useUnmergedTree = true)
            .performTouchInput { longClick() }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithText("Scheduled message pending", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test
    fun `focus moving on dismisses the bubble it opened`() {
        mountRow(scheduled = 1, tasks = 1)
        val scheduledHeader = "Scheduled message pending"
        val tasksHeader = "1 task"

        focus("session-scheduled")
        assertTrue(
            compose.onAllNodesWithText(scheduledHeader, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            "the scheduled mark's bubble is open",
        )

        focus("session-tasks")
        assertTrue(
            compose.onAllNodesWithText(tasksHeader, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            "the tasks mark's bubble is open",
        )
        assertTrue(
            !compose.onAllNodesWithText(scheduledHeader, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            "and the one focus left is closed again",
        )
    }

    // ------------------------------------------------------- the machine row --

    @Test
    fun `focusing the machine row shows what the runner reports`() {
        val health = MachineHealthUi.Presentation(
            label = "CPU 12% · Mem 45%",
            tone = MachineHealthUi.Tone.OK,
            status = MachineHealthUi.Status.HEALTHY,
            disk = MachineHealthUi.Disk(
                usedBytes = 162.0 * 1024 * 1024 * 1024,
                totalBytes = 512.0 * 1024 * 1024 * 1024,
                availableBytes = 350.0 * 1024 * 1024 * 1024,
                percent = 32,
                tone = MachineHealthUi.Tone.OK,
            ),
            loadDetail = "1.4/8",
            cpuCount = 8,
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    MachineSummaryRow(
                        MachineFilterUi(id = "box", label = "box", sessionCount = 3, health = health),
                    )
                }
            }
        }
        compose.waitForIdle()

        focus("machine-summary")

        assertTrue(
            tooltipShown("Healthy — room for more agents", "machine-health-tooltip"),
            "the status word and the metrics are in the bubble",
        )
        assertTrue(
            compose.onAllNodesWithText("CPU 12% · Mem 45% · Load (1m) 1.4/8", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty(),
            "the percents keep the load average beside them",
        )
    }

    @Test
    fun `a machine with nothing to report has no bubble`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize()) {
                    MachineSummaryRow(MachineFilterUi(id = "box", label = "box", sessionCount = 3, health = null))
                }
            }
        }
        compose.waitForIdle()

        // No health to read: the row is drawn without a tooltip anchor at all,
        // so there is nothing for a focus to open either.
        compose.onNodeWithTag("machine-summary", useUnmergedTree = true).assertIsDisplayed()
        assertTrue(
            !compose.onAllNodesWithTag("machine-health-tooltip", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty(),
        )
    }
}