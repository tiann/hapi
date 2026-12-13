package app.hapi.companion.feature.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.blocks.AgentEventBlockView
import app.hapi.companion.feature.chat.blocks.AgentReasoningBlockView
import app.hapi.companion.feature.chat.blocks.AgentTextBlockView
import app.hapi.companion.feature.chat.blocks.CliOutputBlockView
import app.hapi.companion.feature.chat.blocks.CodexReviewBlockView
import app.hapi.companion.feature.chat.blocks.GeneratedImageBlockView
import app.hapi.companion.feature.chat.blocks.ToolCallBlockView
import app.hapi.companion.feature.chat.blocks.ToolGroupBlockView
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentReasoningBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.ChatBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.GeneratedImageBlock
import app.hapi.protocol.chat.ToolCallBlock
import app.hapi.protocol.chat.ToolGroupBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import coil.ImageLoader
import java.io.File

/**
 * Hub-scoped media plumbing for chat blocks: the authed Coil loader, the
 * generated-image URL builder, the hub-relative media resolver used by
 * markdown inline images, the session-workspace image reader those images fall
 * back to (a relative `![](shots/x.png)` is a file in the session's workspace,
 * not a hub URL), and the raw byte fetcher used by non-image generated media
 * (video/audio/file download to the media cache) — all from `HubGraph`. Null
 * loader/fetcher (previews, tests) degrade: images to a filename placeholder,
 * inline images to a link fallback, gated media to the unavailable error line.
 */
data class ChatMedia(
    val imageLoader: ImageLoader?,
    val generatedImageUrl: (imageId: String) -> String?,
    /**
     * Resolves a hub-relative markdown image src to an absolute URL for the
     * authed loader; a null return (or the default) degrades to a link.
     */
    val hubMediaUrl: (path: String) -> String? = { null },
    val fetchGeneratedMedia: (suspend (url: String, imageId: String, fileName: String) -> File)? = null,
    /**
     * Reads one session-workspace file through the authed files route
     * (`gateway.readFile`) and answers the base64 of its bytes — the payload a
     * markdown relative image is decoded from, as the
     * web's `ChatMarkdownImage` does. Null (or the default) ⇒ relative srcs
     * cannot be read in place and keep the hub-URL / link degradation; a null
     * result from a wired reader means the hub has no such file (404 is the
     * ordinary answer) and the image degrades to its link.
     */
    val readWorkspaceImageContent: (suspend (path: String) -> String?)? = null,
)

val LocalChatMedia = staticCompositionLocalOf {
    ChatMedia(imageLoader = null, generatedImageUrl = { null })
}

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
) = ChatBlockCard(block, basePath, modifier, processSteps, target = null)

/** The transcript can mark a single card, including a target nested in a group. */
internal data class TranscriptCardTarget(val memberId: String?, val revealKey: String?, val modifier: Modifier)

@Composable
internal fun ChatBlockCard(
    block: VisibleChatBlock,
    basePath: String?,
    modifier: Modifier,
    processSteps: Int?,
    target: TranscriptCardTarget?,
) {
    val cardMarker = target?.takeIf { it.memberId == null }?.modifier ?: Modifier
    val cardModifier = modifier.then(cardMarker)
    when (block) {
        is UserTextBlock -> UserTextBlockView(block, modifier, bubbleModifier = cardMarker)
        is AgentTextBlock -> AgentTextBlockView(block, cardModifier)
        is AgentReasoningBlock -> AgentReasoningBlockView(block, cardModifier)
        is AgentEventBlock -> AgentEventBlockView(block, cardModifier)
        is CliOutputBlock -> CliOutputBlockView(block, cardModifier)
        is GeneratedImageBlock -> GeneratedImageBlockView(block, cardModifier)
        is CodexReviewBlock -> CodexReviewBlockView(block, cardModifier)
        is ToolCallBlock -> ToolCallBlockView(block, basePath, cardModifier, processSteps)
        // The display mode has already spoken where the blocks were built
        // (the ViewModel's projection, web `getToolCardDisplayPresentation`):
        // `grouped` groups every eligible tool, `compact`/`detailed` switch
        // to `classified`, where only the Codex exploration commands stay
        // grouped. So a ToolGroupBlock here — whichever mode is set — is a
        // group the projection chose to compose, and it renders as one; the
        // card never re-splits what the mode already decided (under
        // `classified` that would dismantle the exploration groups).
        is ToolGroupBlock -> ToolGroupBlockView(block, basePath, cardModifier, target?.takeIf { it.memberId != null })
    }
}
