package app.hapi.companion.feature.chat.nativeview

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import app.hapi.companion.feature.chat.ChatBlockCard
import app.hapi.companion.feature.chat.ChatInspectionActions
import app.hapi.companion.feature.chat.ChatInteractions
import app.hapi.companion.feature.chat.LocalChatInspection
import app.hapi.companion.feature.chat.LocalChatInteractions
import app.hapi.companion.feature.chat.TranscriptLinkTarget
import app.hapi.companion.feature.chat.TranscriptRichPlan
import app.hapi.companion.feature.chat.TranscriptRow
import app.hapi.companion.feature.chat.toTranscriptRow
import app.hapi.companion.feature.chat.transcriptKey
import app.hapi.companion.feature.chat.transcriptRichPlan
import app.hapi.companion.ui.markdown.LocalMarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownLinkHandler
import app.hapi.companion.ui.markdown.MarkdownRenderCache
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatAttachment
import app.hapi.protocol.chat.ChatToolCall
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.ToolGroupingOptions
import app.hapi.protocol.chat.ToolState
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.buildVisibleChatBlocks
import app.hapi.protocol.markdown.HrefDecision
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray

/** Small offline window of production protocol blocks. Construct once per test; blocks are mutable. */
internal class HybridTranscriptRowsFixture {
    val plain = user("plain", 1, "第一行\nHi 🙂\nمرحبا")

    // Let the protocol assign group identity, labels, boundaries and its collapsed default.
    val toolGroup = buildVisibleChatBlocks(
        listOf(
            tool("read", 2, "Read", buildJsonObject { put("file_path", "$BASE_PATH/README.md") }, "# Fixture workspace"),
            tool("search", 3, "Grep", buildJsonObject { put("pattern", "Fixture") }, "README.md:1:# Fixture workspace"),
        ),
        ToolGroupingOptions(hasMoreMessages = false, groupingMode = "grouped"),
    ).filterIsInstance<ToolGroupBlock>().single()

    val rich = AgentTextBlock(
        id = "hybrid-rich",
        localId = null,
        createdAt = time(4),
        invokedAt = null,
        text = "**Fixture result** with `inline code` and [details]($LINK_URL).",
        meta = null,
    )

    // Small enough to draw a real inline DiffView; its header still opens the tool details.
    val standaloneTool = tool(
        id = "patch",
        order = 5,
        name = "CodexPatch",
        input = buildJsonObject {
            putJsonArray("changes") {
                addJsonObject {
                    put("path", "src/fixture.txt")
                    put("type", "update")
                    put("unified_diff", "--- a/src/fixture.txt\n+++ b/src/fixture.txt\n@@ -1 +1 @@\n-before\n+after\n")
                }
            }
        },
        result = "Updated src/fixture.txt",
    )

    val failedWithAttachment = user(
        id = "failed-with-attachment",
        order = 6,
        text = "Please review these attachments.",
        failed = true,
        attachments = listOf(
            ChatAttachment("hybrid-file", FILE_NAME, "application/pdf", 2_048.0, "/uploads/$FILE_NAME"),
            ChatAttachment(
                id = "hybrid-image",
                filename = IMAGE_NAME,
                mimeType = "image/png",
                size = 111.0,
                path = "/uploads/$IMAGE_NAME",
                previewUrl = "data:image/png;base64,$IMAGE_PNG",
            ),
        ),
    )
    val failedTextOnly = user("failed-text-only", 7, "Retry or edit this prompt.", failed = true)

    val blocks: List<VisibleChatBlock> = listOf(plain, toolGroup, rich, standaloneTool, failedWithAttachment, failedTextOnly)

    fun plainRow(revision: Long = 0): TranscriptRow = plain.toTranscriptRow(revision, plain.text)

    suspend fun richRow(cache: MarkdownRenderCache, revision: Long = 0): TranscriptRow {
        val plan = cache.transcriptRichPlan(rich.text)
        check(plan is TranscriptRichPlan.Rich) { "Fixture must exercise the native rich-text path: $plan" }
        return plan.toTranscriptRow(rich.transcriptKey, revision)
    }

    companion object {
        const val BASE_PATH = "/fixture/workspace"
        const val FILE_NAME = "hybrid-notes.pdf"
        const val IMAGE_NAME = "hybrid-preview.png"
        const val LINK_URL = "https://example.test/hybrid-details"
        // 32x24 checkerboard, embedded so the real preview/viewer need no hub or file I/O.
        private const val IMAGE_PNG = "iVBORw0KGgoAAAANSUhEUgAAACAAAAAYCAIAAAAUMWhjAAAANklEQVR4nGP4digMK1Ip2IgVkaqeYdSCUQuGgAXUMgiX+lELRi0YChZQyyBc6kctGLVgCFgAAEYG/L2nRBIBAAAAAElFTkSuQmCC"
    }
}

private fun time(order: Int): Long = 1_797_000_000_000L + order * 1_000L

private fun user(
    id: String,
    order: Int,
    text: String,
    failed: Boolean = false,
    attachments: List<ChatAttachment>? = null,
) = UserTextBlock(
    id = "hybrid-$id",
    localId = "hybrid-local-$id",
    createdAt = time(order),
    invokedAt = time(order).takeUnless { failed },
    text = text,
    attachments = attachments,
    status = if (failed) "failed" else "sent",
    originalText = null,
    meta = null,
)

private fun tool(id: String, order: Int, name: String, input: JsonObject, result: String): ToolCallBlock = ToolCallBlock(
    id = "hybrid-block-$id",
    localId = null,
    createdAt = time(order),
    invokedAt = null,
    tool = ChatToolCall(
        id = "hybrid-tool-$id", name = name, state = ToolState.COMPLETED, input = input,
        createdAt = time(order), executionDurationMs = 120.0, description = null, result = JsonPrimitive(result),
    ),
    children = emptyList(),
    meta = null,
)

internal sealed interface HybridFixtureAction {
    data class OpenTool(val blockId: String) : HybridFixtureAction
    data class OpenGroup(val blockId: String) : HybridFixtureAction
    data class OpenMessage(val blockId: String) : HybridFixtureAction
    data class Retry(val localId: String) : HybridFixtureAction
    data class Edit(val localId: String) : HybridFixtureAction
    data class Dismiss(val localId: String) : HybridFixtureAction
    data class OpenLink(val target: TranscriptLinkTarget) : HybridFixtureAction
}

/** Observe what the real UI dispatches; the fixture does not implement sending or navigation. */
@Composable
internal fun HybridFixtureActions(onAction: (HybridFixtureAction) -> Unit, content: @Composable () -> Unit) {
    val current = rememberUpdatedState(onAction)
    val inspection = remember {
        object : ChatInspectionActions {
            override fun openTool(id: String) = current.value(HybridFixtureAction.OpenTool(id))
            override fun openGroup(id: String) = current.value(HybridFixtureAction.OpenGroup(id))
            override fun openMessage(id: String) = current.value(HybridFixtureAction.OpenMessage(id))
        }
    }
    val interactions = remember {
        ChatInteractions(
            flavor = "codex",
            permissionOverrides = emptyMap(),
            resolvePermission = { _, _ -> error("Fixture has no approval requests") },
            retryFailedMessage = { current.value(HybridFixtureAction.Retry(it)) },
            editFailedMessage = { current.value(HybridFixtureAction.Edit(it)) },
            dropFailedMessage = { current.value(HybridFixtureAction.Dismiss(it)) },
        )
    }
    val links = remember {
        object : MarkdownLinkHandler {
            override fun onFilePath(path: String, line: Int?) = send(TranscriptLinkTarget.File(path, line))
            override fun onSessionReference(sessionId: String) = send(TranscriptLinkTarget.Session(sessionId))
            override fun onUrl(url: String, decision: HrefDecision) = send(TranscriptLinkTarget.Url(url, decision))
            override fun onSpaRoute(target: String) = send(TranscriptLinkTarget.Navigate(target))
            private fun send(target: TranscriptLinkTarget) = current.value(HybridFixtureAction.OpenLink(target))
        }
    }
    CompositionLocalProvider(
        LocalChatInspection provides inspection,
        LocalChatInteractions provides interactions,
        LocalMarkdownLinkHandler provides links,
        content = content,
    )
}

/** For a standalone card slot. A host with its own row layout can use [HybridFixtureActions] alone. */
@Composable
internal fun HybridFixtureCard(
    block: VisibleChatBlock,
    onAction: (HybridFixtureAction) -> Unit,
    modifier: Modifier = Modifier,
) {
    HybridFixtureActions(onAction) {
        ChatBlockCard(block, basePath = HybridTranscriptRowsFixture.BASE_PATH, modifier = modifier)
    }
}
