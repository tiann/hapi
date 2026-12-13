package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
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
 * P6z B — the "pending" mark says *what* is pending, not only that something is.
 *
 * A row with `pendingRequests` lists their tools on the mark's tooltip, up to
 * [PENDING_TOOLTIP_MAX_TOOLS] names, and counts the rest: "+N more". One tool
 * of many requests is named once and counted (`Bash`, "+3 more") — five
 * identical lines would say less than that. The tool names are the hub's tokens
 * and are never translated.
 *
 * P7a adds the kind: the mark stands for one kind of ask, so its body lists
 * that kind only and names it ("Approve:" / "Reply to:"), and "+N more" is
 * suppressed while the queue mixes kinds — the hub's total adds both together.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class P6zPendingTooltipTest {

    @get:Rule
    val compose = createComposeRule()

    private fun request(tool: String, kind: String = "permission") =
        PendingRequest(id = "r-$tool-${kind}", kind = kind, tool = tool, since = 0)

    /** The tooltip of a queue that is all one kind, as the row builds it. */
    private fun tooltipOf(requests: List<PendingRequest>, kind: RequestKind = RequestKind.Permission) =
        pendingToolTooltip(
            requests = requests,
            kind = kind,
            pendingRequestKinds = requests.map { it.kind }.distinct(),
            pendingRequestsCount = requests.size,
        )

    @Test
    fun `a handful of tools is listed as they came, with nothing counted`() {
        val tooltip = tooltipOf(listOf(request("Bash"), request("Edit"), request("Read", "input")))
        assertEquals(listOf("Bash", "Edit"), tooltip.tools, "the input request belongs to the other kind's mark")
        assertEquals(0, tooltip.more)
        assertTrue(!tooltip.isEmpty)
    }

    @Test
    fun `one tool of several requests is named once and the rest counted`() {
        val tooltip = tooltipOf(List(4) { request("Bash") })
        assertEquals(listOf("Bash"), tooltip.tools, "one type: the name does not repeat")
        assertEquals(3, tooltip.more, "and how many more of it are waiting")

        val single = tooltipOf(listOf(request("Bash")))
        assertEquals(listOf("Bash"), single.tools)
        assertEquals(0, single.more)
    }

    @Test
    fun `more tools than the cap list five and count the rest`() {
        val tools = listOf("Bash", "Edit", "Read", "Grep", "Write", "WebFetch", "Task")
        val tooltip = tooltipOf(tools.map { request(it) })
        assertEquals(listOf("Bash", "Edit", "Read", "Grep", "Write"), tooltip.tools)
        assertEquals(2, tooltip.more, "the two tools past the cap are counted, not dropped")
        assertEquals(PENDING_TOOLTIP_MAX_TOOLS, tooltip.tools.size)
    }

    @Test
    fun `repeats of a shown tool are not counted as missing`() {
        // Six requests over three tools: everything is named, so nothing is "+N more".
        val tooltip = tooltipOf(
            listOf(request("Bash"), request("Edit"), request("Bash"), request("Read"), request("Edit"), request("Bash")),
        )
        assertEquals(listOf("Bash", "Edit", "Read"), tooltip.tools)
        assertEquals(0, tooltip.more)
    }

    @Test
    fun `a summary with no tools says nothing and a blank tool names nothing`() {
        assertTrue(tooltipOf(emptyList()).isEmpty)
        assertTrue(tooltipOf(listOf(request("   "))).isEmpty)
        // A blank tool among real ones does not become a line of its own.
        assertEquals(listOf("Bash"), tooltipOf(listOf(request(" "), request("Bash"))).tools)
    }

    @Test
    fun `the tooltip text renders the names untranslated and the count after them`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface { PendingRequestsTooltip(PendingToolTooltip(listOf("Bash", "Edit"), more = 3), RequestKind.Permission) }
            }
        }
        compose.onNodeWithText("Bash").assertIsDisplayed()
        compose.onNodeWithText("Edit").assertIsDisplayed()
        compose.onNodeWithText("+3 more").assertIsDisplayed()
        // The word above them is the mark's own "pending".
        compose.onNodeWithText("pending").assertIsDisplayed()
    }

    @Test
    fun `a single-type queue reads as the tool and how many more`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface { PendingRequestsTooltip(PendingToolTooltip(listOf("Bash"), more = 4), RequestKind.Permission) }
            }
        }
        compose.onNodeWithText("Bash").assertIsDisplayed()
        compose.onNodeWithText("+4 more").assertIsDisplayed()
        assertEquals(
            1,
            compose.onAllNodesWithTag("session-pending-tool", useUnmergedTree = true).fetchSemanticsNodes().size,
            "one line for one tool",
        )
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

    @Test
    fun `the row's mark opens the tooltip with the queue on a long press`() {
        // One kind: the mark stands for one kind of ask (P7a), so a mixed queue
        // would list only its own tools here.
        val pending = listOf(request("Bash"), request("Bash"), request("Edit"))
        mountRow(pending)
        compose.onNodeWithTag("session-pending-request", useUnmergedTree = true).performTouchInput { longClick() }
        compose.waitUntil(5_000) {
            compose.onAllNodesWithTag("session-pending-tooltip", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        assertTrue(
            compose.onAllNodesWithText("Bash", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            "the tool name is in the tooltip, untranslated",
        )
        assertTrue(
            compose.onAllNodesWithText("Edit", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty(),
            "every pending tool of that kind is named",
        )
        // Two tools, no cap: nothing is counted.
        assertEquals(
            0,
            compose.onAllNodesWithTag("session-pending-more", useUnmergedTree = true).fetchSemanticsNodes().size,
        )
    }
}