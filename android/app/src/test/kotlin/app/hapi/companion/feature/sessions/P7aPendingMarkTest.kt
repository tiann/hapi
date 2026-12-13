package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.longClick
import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.PendingRequest
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SummaryText
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P7a A — the row's "pending" mark speaks its queue.
 *
 * P6z put the queue on the mark's tooltip, which costs a long press (and a
 * keyboard has no long press to give). The mark now carries the same three
 * things as its `contentDescription` — its word, the sentence naming the kind
 * and the tools waiting, and "+N more" — so a screen reader reaches them with
 * no gesture at all. The tooltip is unchanged and still opens on a long press.
 *
 * The kind matters twice: the mark stands for one kind of ask, so its body
 * lists that kind's tools and no others, and "+N more" is suppressed while the
 * queue mixes kinds (the hub's `pendingRequestsCount` adds both kinds
 * together — web `AttentionTooltipDetail`). All requests and tools are
 * synthetic.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class P7aPendingMarkTest {

    @get:Rule
    val compose = createComposeRule()

    private fun request(tool: String, kind: String = "permission") =
        PendingRequest(id = "r-$tool-${kind}", kind = kind, tool = tool, since = 0)

    private fun tooltipOf(
        requests: List<PendingRequest>,
        kind: RequestKind,
        count: Int = requests.size,
    ) = pendingToolTooltip(
        requests = requests,
        kind = kind,
        pendingRequestKinds = requests.map { it.kind }.distinct(),
        pendingRequestsCount = count,
    )

    // ── The description the mark speaks ─────────────────────────────────────

    @Test
    fun `the description names the word, the kind and the tools`() {
        val description = pendingMarkDescription(
            label = "pending",
            body = "Approve:",
            waiting = PendingToolTooltip(listOf("Bash", "Edit"), more = 0),
            moreLabel = null,
        )

        assertEquals("pending · Approve: Bash, Edit", description)
    }

    @Test
    fun `the description counts the requests no line names`() {
        val description = pendingMarkDescription(
            label = "pending",
            body = "Approve:",
            waiting = PendingToolTooltip(listOf("Bash"), more = 3),
            moreLabel = "+3 more",
        )

        assertEquals("pending · Approve: Bash · +3 more", description)
    }

    @Test
    fun `an answer asks for a reply, not for an approval`() {
        assertEquals(
            "pending · Reply to: AskUserQuestion",
            pendingMarkDescription(
                label = "pending",
                body = "Reply to:",
                waiting = PendingToolTooltip(listOf("AskUserQuestion"), more = 0),
                moreLabel = null,
            ),
        )
    }

    @Test
    fun `an empty queue speaks only the mark's own word`() {
        assertEquals(
            "pending",
            pendingMarkDescription(
                label = "pending",
                body = "Approve:",
                waiting = PendingToolTooltip(emptyList(), more = 0),
                moreLabel = null,
            ),
        )
    }

    // ── Kind by kind ────────────────────────────────────────────────────────

    @Test
    fun `the permission mark lists the permission tools and the input mark the answers`() {
        val requests = listOf(request("Bash"), request("AskUserQuestion", "input"), request("Edit"))

        val permission = tooltipOf(requests, RequestKind.Permission)
        assertEquals(listOf("Bash", "Edit"), permission.tools, "the answer is the other mark's")
        assertEquals(0, permission.more, "a mixed queue counts nothing: the total adds both kinds")

        val input = tooltipOf(requests, RequestKind.Input)
        assertEquals(listOf("AskUserQuestion"), input.tools)
        assertEquals(0, input.more)
    }

    @Test
    fun `a single-kind queue counts the hub's whole total, not the capped slice`() {
        // The summary carries five requests at most; the hub's count is the
        // authority, so a queue of nine says "+8 more" rather than "+4".
        val slice = List(5) { request("Bash") }

        val tooltip = tooltipOf(slice, RequestKind.Permission, count = 9)

        assertEquals(listOf("Bash"), tooltip.tools)
        assertEquals(8, tooltip.more)
    }

    @Test
    fun `a mixed queue still names each tool once, it only drops the count`() {
        // The dedup is the better copy (P6z) and survives the mixed case.
        val requests = listOf(request("Bash"), request("Bash"), request("Bash"), request("Read", "input"))

        val permission = tooltipOf(requests, RequestKind.Permission, count = 4)

        assertEquals(listOf("Bash"), permission.tools)
        assertEquals(0, permission.more, "the hub's total mixes the kinds, so it is not reported")
    }

    @Test
    fun `a kind with no requests has nothing to say`() {
        val requests = listOf(request("AskUserQuestion", "input"))

        val permission = tooltipOf(requests, RequestKind.Permission)

        assertTrue(permission.isEmpty, "the mark for a kind nobody is waiting on renders no tooltip")
        assertEquals(emptyList(), permission.tools)
    }

    // ── The row itself ──────────────────────────────────────────────────────

    @Test
    fun `the mark's description reaches a screen reader without a gesture`() {
        mountRow(listOf(request("Bash"), request("Bash"), request("Bash"), request("Bash")))

        val node = compose.onNodeWithTag("session-pending-request", useUnmergedTree = true).fetchSemanticsNode()
        val description = node.config[SemanticsProperties.ContentDescription].joinToString()

        assertTrue(description.contains("Bash"), "the tool is spoken: $description")
        assertTrue(description.contains("+3 more"), "and the queue behind it: $description")
        assertTrue(description.contains("Approve:"), "and what it asks for: $description")
    }

    @Test
    fun `the tooltip still opens on a long press`() {
        mountRow(listOf(request("Bash"), request("Edit")))

        compose.onNodeWithTag("session-pending-request", useUnmergedTree = true).performTouchInput { longClick() }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithTag("session-pending-tooltip", useUnmergedTree = true)
                .fetchSemanticsNodes().isNotEmpty()
        }
        compose.onNodeWithText("Approve:", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithText("Bash", useUnmergedTree = true).assertIsDisplayed()
    }

    private fun mountRow(pending: List<PendingRequest>) {
        val summary = SessionSummary(
            id = "s-pending",
            active = true,
            activeAt = 0,
            updatedAt = 1_700_000_000_000,
            metadata = SessionSummaryMetadata(
                path = "/data/github/hapi",
                flavor = "claude",
                summary = SummaryText("Porting the session list to Compose"),
            ),
            pendingRequestsCount = pending.size,
            pendingRequestKinds = pending.map { it.kind }.distinct(),
            pendingRequests = pending,
        )
        val row = SessionRowUi(
            summary = summary,
            title = "Waiting on a tool",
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
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }
}
