package app.hapi.companion.specimens

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.unit.DpRect
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ChatHeader
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.feature.chat.ChatTranscript
import app.hapi.companion.feature.chat.ChatUiState
import app.hapi.companion.feature.chat.HeaderAction
import app.hapi.companion.feature.chat.HeaderSecondary
import app.hapi.companion.feature.chat.HeaderSecondary.Kind
import app.hapi.companion.feature.chat.InactiveSessionBanner
import app.hapi.companion.feature.chat.LoadFailed
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.chat.blocks.AgentEventBlockView
import app.hapi.companion.feature.chat.blocks.AgentReasoningBlockView
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.previewToolCall
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.data.store.ChatHistoryPagingState
import app.hapi.protocol.chat.AgentEvent
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolState
import app.hapi.companion.feature.chat.stableId
import app.hapi.protocol.chat.UserTextBlock
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The conversation page's chrome and plain parts against the web's
 * measurements: the header's one line of metadata, the stopped session's
 * notice, a short thread (it starts at the top), the thinking card, the
 * system status line and a tool card's elapsed time. Fake data, no hub.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ChatChromeSpecimenTest {
    @get:Rule val compose = createComposeRule()

    @Test fun headerLight() = header(SpecimenTheme.Light)
    @Test fun headerDark() = header(SpecimenTheme.Dark)
    @Test fun headerOled() = header(SpecimenTheme.Oled)
    @Test fun bannerLight() = banner(SpecimenTheme.Light)
    @Test fun bannerDark() = banner(SpecimenTheme.Dark)
    @Test fun bannerOled() = banner(SpecimenTheme.Oled)
    @Test fun blocksLight() = blocks(SpecimenTheme.Light)
    @Test fun blocksDark() = blocks(SpecimenTheme.Dark)
    @Test fun blocksOled() = blocks(SpecimenTheme.Oled)
    @Test fun loadFailureLight() = loadFailure(SpecimenTheme.Light)
    @Test fun loadFailureDark() = loadFailure(SpecimenTheme.Dark)
    @Test fun loadFailureOled() = loadFailure(SpecimenTheme.Oled)

    /**
     * The failure state (web `MessageLoadFailure`): the app's sentence, one
     * line of its hint, and the button that asks again — "Retrying…" while an
     * attempt is out, which is the state a cold open that failed sits in
     * between two tries.
     */
    private fun loadFailure(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 0.dp) {
                Box(Modifier.fillMaxWidth().height(240.dp)) {
                    LoadFailed(retrying = true, onRetry = {})
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Retrying…").assertIsDisplayed()
        compose.captureSpecimen("chat-load-failed", theme)
    }

    /**
     * `SessionHeader.tsx` on a phone (412px), measured on its reference shot:
     * 64 tall; the title block from 52 with its title line 12 under the bar's
     * top; the agent's name 70 in and the one item 8px after it; the buttons
     * 32 wide and 8 apart, the last ending 12 from the edge.
     */
    @Test fun headerSitsWhereTheWebPutsIt() {
        val header = ChatHeaderUi(
            title = "分页修复说明", agentLabel = "claude", secondary = HeaderSecondary(Kind.PROJECT, "hapi/ref-text"),
            flavor = "claude", active = false, thinking = false,
        )
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) { HeaderBar(header) }
        }
        compose.waitForIdle()
        val top = 20.dp
        fun rect(tag: String? = null, text: String? = null, description: String? = null): DpRect = with(compose.density) {
            val node = when {
                tag != null -> compose.onNodeWithTag(tag, useUnmergedTree = true)
                text != null -> compose.onNodeWithText(text, useUnmergedTree = true)
                // Unmerged: the clickable's merged node is its 48px touch target.
                else -> compose.onNodeWithContentDescription(description!!, useUnmergedTree = true)
            }.fetchSemanticsNode()
            DpRect(node.boundsInRoot.left.toDp(), node.boundsInRoot.top.toDp(), node.boundsInRoot.right.toDp(), node.boundsInRoot.bottom.toDp())
        }
        val title = rect(text = "分页修复说明")
        assertEquals(52.dp, title.left)
        assertEquals(top + 12.dp, title.top)
        // The name's line is 36..52; its 14px of glyph box sits centred in it.
        val agent = rect(text = "claude")
        assertEquals(70.dp, agent.left)
        assertEquals(top + 44.dp, (agent.top + agent.bottom) / 2)
        // …and the one item 8px after the name (`gap-2`); how wide the name sets is the font's.
        assertEquals(agent.right + 8.dp, rect(tag = "chat-header-secondary").left)
        val files = rect(description = "Session files")
        val more = rect(description = "Session actions")
        assertEquals(328.dp, files.left)
        assertEquals(368.dp, more.left)
        assertEquals(400.dp, more.right)
        assertEquals(32.dp, more.bottom - more.top)
        assertEquals(32.dp, more.right - more.left)
        assertEquals(top + 16.dp, more.top)
    }

    /**
     * The notice (`SessionChat.tsx`): a full-width strip of the subtle
     * background, 12px of padding around one centred 14/20 line — 44 tall
     * for one line — and nothing else on it.
     */
    @Test fun bannerIsAFullWidthStripOfOneLine() {
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) { InactiveSessionBanner(InactiveSessionBanner.DISCONNECTED) }
        }
        compose.waitForIdle()
        val strip = rect("chat-inactive-banner")
        assertEquals(412.dp, strip.right - strip.left)
        assertEquals(44.dp, strip.bottom - strip.top)
        compose.onNodeWithText("The agent is not connected.").assertIsDisplayed()
        // No button of its own: Reopen is a row of the header's menu, as on the web.
        assertEquals(1, compose.onNodeWithTag("chat-inactive-banner", useUnmergedTree = true).fetchSemanticsNode().children.size)
    }

    /** A short thread starts right under the thread's 12px padding and its 1px anchor, as on the web — it does not sink to the bottom. */
    @Test fun aShortThreadStartsAtTheTop() {
        val state = shortThread()
        compose.setContent {
            Specimen(SpecimenTheme.Light, margins = 0.dp) {
                Box(Modifier.fillMaxWidth().height(600.dp)) {
                    ChatTranscript(
                        state = state, paging = ChatHistoryPagingState(), jumpToken = 0, jumpingLatest = false,
                        onViewport = { _, _ -> }, onLayout = { _, _ -> }, onRetryHistory = {}, onJumpToLatest = {},
                    )
                }
            }
        }
        compose.waitForIdle()
        val first = rect("chat-row-${state.blocks.first().stableId}")
        // …under the padding and the thread's 1px anchor (web `h-px w-full`).
        assertEquals(20.dp + 13.dp, first.top)
        // The rows are 12px apart: the first is 96 tall (76 + 4 + 20 − 4 … measured below), so only the gap is asserted.
        val second = rect("chat-row-${state.blocks.last().stableId}")
        assertEquals(12.dp, second.top - first.bottom)
    }

    private fun rect(tag: String): DpRect = with(compose.density) {
        val node = compose.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
        DpRect(node.boundsInRoot.left.toDp(), node.boundsInRoot.top.toDp(), node.boundsInRoot.right.toDp(), node.boundsInRoot.bottom.toDp())
    }

    private fun header(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 0.dp) { Headers() }
        }
        compose.captureSpecimen("chat-header", theme)
    }

    /** The web picks one item after the agent: one bar for each kind it can pick. */
    @Composable private fun Headers() {
        val now = System.currentTimeMillis()
        fun bar(agent: String?, item: HeaderSecondary?) =
            ChatHeaderUi(title = "分页修复说明", agentLabel = agent, secondary = item, flavor = agent, active = false, thinking = false)
        val bars = listOf(
            bar("claude", HeaderSecondary(Kind.PROJECT, "hapi/ref-text")),
            bar("codex", HeaderSecondary(Kind.MACHINE, "Beef box")),
            bar("claude", HeaderSecondary(Kind.LAST_ACTIVE, at = now - 5 * 60_000)),
            bar("claude", HeaderSecondary(Kind.MODEL, "Opus")),
            bar("codex", HeaderSecondary(Kind.REASONING, "high")),
            bar("codex", HeaderSecondary(Kind.FAST_MODE, "fast")),
            bar("claude", HeaderSecondary(Kind.WORKTREE, "fix/pager")),
            bar("claude", HeaderSecondary(Kind.CREATED_AT, at = now - 86_400_000)),
            bar(null, null),
        )
        Column { bars.forEach { HeaderBar(it) } }
    }

    @Composable
    private fun HeaderBar(header: ChatHeaderUi, reconnecting: Boolean = false) {
        ChatHeader(header, reconnecting = reconnecting, onBack = {}, onRetry = {}, modifier = Modifier.padding(end = 8.dp)) {
            HeaderAction(HapiIcons.Files, "Session files", {})
            HeaderAction(HapiIcons.MoreVertical, "Session actions", {})
        }
    }

    private fun banner(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 0.dp) {
                Column {
                    InactiveSessionBanner(InactiveSessionBanner.DISCONNECTED_RESUME)
                    InactiveSessionBanner(InactiveSessionBanner.DISCONNECTED)
                    InactiveSessionBanner(InactiveSessionBanner.AUTO_RESUME)
                    InactiveSessionBanner(InactiveSessionBanner.CANNOT_RESUME)
                }
            }
        }
        compose.captureSpecimen("chat-banner", theme)
    }

    /** The thinking card closed and open, two system lines, a finished and a running tool with their elapsed time. */
    private fun blocks(theme: SpecimenTheme) {
        compose.setContent {
            Specimen(theme, margins = 12.dp) {
                Column {
                    CompositionLocalProvider(LocalChatSettings provides ChatSettings(reasoningCollapsed = false)) {
                        AgentReasoningBlockView(AgentReasoningBlock("r1", null, 0, null, text = REASONING, meta = null))
                    }
                    AgentReasoningBlockView(AgentReasoningBlock("r2", null, 0, null, text = REASONING, meta = null))
                    AgentEventBlockView(event("e1", "type" to "error", "message" to "Agent process exited unexpectedly"))
                    AgentEventBlockView(event("e2", "type" to "title-changed", "title" to "Pagination fix"))
                    ToolCallBlockView(timed("t1", ToolState.COMPLETED, 18_400.0), basePath = "/repo")
                    ToolCallBlockView(timed("t2", ToolState.RUNNING), basePath = "/repo")
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("18.4s").assertIsDisplayed()
        compose.captureSpecimen("chat-blocks", theme)
    }

    private fun event(id: String, vararg pairs: Pair<String, String>) = AgentEventBlock(
        id = id, createdAt = System.currentTimeMillis() - 3_600_000, invokedAt = null,
        event = AgentEvent.of(JsonObject(pairs.associate { (k, v) -> k to JsonPrimitive(v) })), meta = null,
    )

    /** A tool call with the web's timing: finished after [durationMs], or running for 12.5s. */
    private fun timed(id: String, state: String, durationMs: Double? = null): ToolCallBlock {
        val block: ToolCallBlock = previewToolCall(id, "Bash", state, mapOf("command" to "bun test"))
        val now = System.currentTimeMillis().toDouble()
        block.tool = block.tool.copy(startedAt = now - (durationMs ?: 12_500.0), completedAt = durationMs?.let { now })
        return block
    }

    private fun shortThread(): ChatUiState {
        val blocks = listOf(
            UserTextBlock("u1", null, 0, null, "Run the unit tests.", null, null, null, null),
            AgentTextBlock("a1", null, 0, null, text = "All 420 tests pass.", meta = null),
        )
        return ChatUiState(
            sessionId = "s", header = ChatHeaderUi("T", active = false, thinking = false), flavor = "claude", basePath = null,
            blocks = blocks, permissionOverrides = emptyMap(), hasMore = false, isLoadingOlder = false, isSyncingTail = false,
            isInitialLoading = false, loadFailed = false, warning = null, tailRevision = 0,
        )
    }

    private companion object {
        const val REASONING = "Reconnect stampedes: each client retries on its own timer, so a hub restart gathers them all at once."
    }
}
