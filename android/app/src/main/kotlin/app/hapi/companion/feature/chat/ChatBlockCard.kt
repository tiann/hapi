package app.hapi.companion.feature.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import app.hapi.companion.feature.chat.blocks.AgentEventBlockView
import app.hapi.companion.feature.chat.blocks.AgentReasoningBlockView
import app.hapi.companion.feature.chat.blocks.AgentTextBlockView
import app.hapi.companion.feature.chat.blocks.CliOutputBlockView
import app.hapi.companion.feature.chat.blocks.CodexReviewBlockView
import app.hapi.companion.feature.chat.blocks.DisplayLinksBlockView
import app.hapi.companion.feature.chat.blocks.GeneratedImageBlockView
import app.hapi.companion.feature.chat.blocks.SessionReceiptBlockView
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.ToolGroupBlockView
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.DisplayLinksBlock
import app.hapi.protocol.chat.GeneratedImageBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.sessionReceipt
import coil.ImageLoader
import java.io.File

/**
 * Hub-scoped media plumbing for chat blocks: the authed Coil loader, the
 * generated-image URL builder (both from `HubGraph`), the raw byte fetcher
 * used by non-image generated media (video/audio/file download to the media
 * cache), and the session-file image loader used by markdown inline images
 * that point at workspace files (`![](chart.png)`). Null loader/fetcher
 * (previews, tests) degrade: images to a filename placeholder, gated media
 * to the unavailable error line, inline images to a link fallback.
 */
data class ChatMedia(
    val imageLoader: ImageLoader?,
    val generatedImageUrl: (imageId: String) -> String?,
    val fetchGeneratedMedia: (suspend (url: String, imageId: String, fileName: String) -> File)? = null,
    /**
     * Coil loader whose only extra component is the session-file fetcher
     * (`SessionImageRequest` → `GET /api/sessions/:id/file`): markdown images
     * pointing at workspace files load through it, so decoding / sizing /
     * memory caching stay Coil's. Null degrades those images to links.
     */
    val sessionFileImageLoader: ImageLoader? = null,
    /** The open session, for [sessionFileImageLoader] requests. */
    val sessionId: String? = null,
    /**
     * Session workspace root (`session.metadata.path`), read lazily because the
     * detail record arrives after the chat composes. Absolute image paths are
     * containment-checked against it, exactly like the web's `workspacePath`.
     */
    val workspacePath: () -> String? = { null },
    /** Workspace root of another session, for images in a peer's quoted reply; may arrive after the card. */
    val peerWorkspacePath: @Composable (sessionId: String) -> String? = { null },
)

val LocalChatMedia = staticCompositionLocalOf {
    ChatMedia(imageLoader = null, generatedImageUrl = { null })
}

/** True when workspace-file markdown images can be fetched for the open session. */
fun ChatMedia.canReadSessionFiles(): Boolean = sessionFileImageLoader != null && sessionId != null

/** Stable LazyColumn key. */
val VisibleChatBlock.stableId: String
    get() = when (this) {
        is ChatBlock -> id
        is ToolGroupBlock -> id
    }

/** LazyColumn contentType (recycling bucket). */
val VisibleChatBlock.contentKind: String
    get() = when (this) {
        is ChatBlock -> kind
        is ToolGroupBlock -> kind
    }

/**
 * One thread entry: dispatches a reduced [VisibleChatBlock] to its card —
 * the Compose analogue of the web's block-kind → component mapping
 * (`HappyThread` user/assistant/system messages + `ToolCard`/`ToolGroupCard`).
 * Also used recursively for tool-call children (sidechains).
 */
@Composable
fun ChatBlockCard(
    block: VisibleChatBlock,
    basePath: String?,
    modifier: Modifier = Modifier,
    processSteps: Int? = null,
    /** Identity of the row's saved state; it outlives the switch from live text to its message. */
    rowKey: String = block.stableId,
) {
    when (block) {
        is UserTextBlock -> {
            val receipt = remember(block.text, block.meta) { block.sessionReceipt }
            if (receipt == null) UserTextBlockView(block, modifier)
            else SessionReceiptBlockView(block.id, receipt, modifier)
        }
        is AgentTextBlock -> AgentTextBlockView(block, modifier)
        is AgentReasoningBlock -> AgentReasoningBlockView(block, modifier, rowKey)
        is AgentEventBlock -> AgentEventBlockView(block, modifier)
        is CliOutputBlock -> CliOutputBlockView(block, modifier)
        is GeneratedImageBlock -> GeneratedImageBlockView(block, modifier)
        is DisplayLinksBlock -> DisplayLinksBlockView(block, modifier)
        is CodexReviewBlock -> CodexReviewBlockView(block, modifier)
        is ToolCallBlock -> ToolCallBlockView(block, basePath, modifier, processSteps)
        is ToolGroupBlock -> ToolGroupBlockView(block, basePath, modifier)
    }
}
