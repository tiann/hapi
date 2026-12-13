package app.hapi.companion.feature.chat.share

import app.hapi.companion.feature.chat.stableId
import app.hapi.protocol.chat.AgentEventBlock
import app.hapi.protocol.chat.AgentTextBlock
import app.hapi.protocol.chat.CliOutputBlock
import app.hapi.protocol.chat.CodexReview
import app.hapi.protocol.chat.CodexReviewBlock
import app.hapi.protocol.chat.GeneratedImageBlock
import app.hapi.protocol.chat.UserTextBlock
import app.hapi.protocol.chat.VisibleChatBlock
import app.hapi.protocol.chat.visibleBlockRole

/** Content shape of one renderable piece of a shared turn. */
enum class ShareTurnSegmentKind {
    /** Prose, rendered with markdown emphasis and its fenced blocks (A/B/C). */
    TEXT,

    /** CLI output: a code block, verbatim (B). */
    CODE,

    /** A picture, drawn in place of its file name (D). */
    IMAGE,

    /** Any other generated file, kept as a one-line name row. */
    FILE,
}

/**
 * Where one picture's bytes come from, resolved by the dialog before layout
 * (D). [key] is the identity the layout and the renderer share, so the same
 * picture referenced twice decodes once.
 */
sealed interface ShareMediaRef {
    val fileName: String
    val mimeType: String?

    /** Stable identity of the picture's bytes. */
    val key: String

    /** A hub-generated image (`GET /api/…/generated-images/:id`). */
    data class Generated(
        val imageId: String,
        override val fileName: String,
        override val mimeType: String?,
    ) : ShareMediaRef {
        override val key: String get() = "generated:$imageId"
    }

    /** A picture attached to a user message (inline preview, else lazy fetch). */
    data class Attachment(
        val messageId: String,
        val attachmentId: String,
        override val fileName: String,
        override val mimeType: String?,
        /** `data:<mime>;base64,…` thumbnail, when the message page carried it. */
        val previewUrl: String?,
    ) : ShareMediaRef {
        override val key: String get() = "attachment:$messageId:$attachmentId"
    }

    /** A picture already on disk. */
    data class LocalFile(
        val path: String,
        override val fileName: String,
        override val mimeType: String? = null,
    ) : ShareMediaRef {
        override val key: String get() = "file:$path"
    }
}

/**
 * One renderable piece of a turn: the user question or a portion of the
 * answer. [role] follows the thread roles (`user` / `assistant`) and decides
 * the visual treatment (right-aligned bubble vs. open text). [media] is the
 * picture an [ShareTurnSegmentKind.IMAGE] segment draws; [text] is then the
 * file name the picture degrades to when its bytes cannot be read.
 */
data class ShareTurnSegment(
    val role: String,
    val kind: ShareTurnSegmentKind,
    val text: String,
    val media: ShareMediaRef? = null,
)

/**
 * Boundary + content rules for sharing one question-and-answer turn as a
 * card. All logic is plain Kotlin so the rules stay directly testable.
 *
 * A turn starts at its user message and ends right before the next user
 * message; everything in between belongs to the answer. Blocks that carry
 * intermediate machinery — thinking notes, tool activity, system events —
 * stay inside the boundary for anchoring purposes but never enter the card.
 */
object ShareTurnSelection {

    /**
     * Blocks whose row may anchor a share action. The web puts its share
     * button on every message (`MessageActions`: `messageElementId ?
     * shareButton : null`), a thinking block or a lone tool card included;
     * only a system event's line has none.
     */
    fun canAnchorShareTurn(block: VisibleChatBlock): Boolean = when (block) {
        is AgentEventBlock -> false

        else -> true
    }

    /**
     * Blocks of the turn containing [target]. The turn starts at [target]
     * itself when it is a user message, otherwise at the nearest user
     * message above it (or at [target] again when none exists in the
     * provided list), and ends right before the next user message. A target
     * missing from the list degrades to just the target block.
     */
    fun selectTurnBlocks(blocks: List<VisibleChatBlock>, target: VisibleChatBlock): List<VisibleChatBlock> {
        val targetIndex = blocks.indexOfFirst { it.stableId == target.stableId }
        if (targetIndex < 0) return listOf(target)

        val start = if (visibleBlockRole(blocks[targetIndex]) == "user") {
            targetIndex
        } else {
            (targetIndex - 1 downTo 0)
                .firstOrNull { visibleBlockRole(blocks[it]) == "user" }
                ?: targetIndex
        }
        val end = (start + 1 until blocks.size)
            .firstOrNull { visibleBlockRole(blocks[it]) == "user" }
            ?: blocks.size
        return blocks.subList(start, end).toList()
    }

    /**
     * Renderable pieces of a turn, in thread order: the user's prompt and its
     * picture attachments, then the answer's prose, CLI output, generated
     * pictures and file rows. Thinking blocks, tool activity and system
     * events produce nothing; blank texts are dropped.
     */
    fun shareableSegments(blocks: List<VisibleChatBlock>): List<ShareTurnSegment> =
        blocks.flatMap(::segmentsFor)

    /** Plain-text rendering of a turn, used when image sharing is unavailable. */
    fun plainText(segments: List<ShareTurnSegment>): String =
        segments.joinToString("\n\n") { it.text }.trim()

    private fun segmentsFor(block: VisibleChatBlock): List<ShareTurnSegment> = when (block) {
        is UserTextBlock -> buildList {
            textSegment("user", block.text.trim())?.let(::add)
            addAll(attachmentSegments(block))
        }

        is CliOutputBlock -> listOfNotNull(
            ShareTurnSegment(
                role = if (block.source == "user") "user" else "assistant",
                kind = ShareTurnSegmentKind.CODE,
                text = block.text.trim(),
            ).takeIf { it.text.isNotEmpty() },
        )

        is AgentTextBlock -> listOfNotNull(textSegment("assistant", block.text.trim()))
        is CodexReviewBlock -> listOfNotNull(textSegment("assistant", codexReviewText(block.review)))
        is GeneratedImageBlock -> generatedSegments(block)
        else -> emptyList()
    }

    /** A user message's attachments: pictures become images, the rest name rows. */
    private fun attachmentSegments(block: UserTextBlock): List<ShareTurnSegment> =
        block.attachments.orEmpty().mapNotNull { attachment ->
            val name = attachment.filename.trim()
            if (name.isEmpty()) return@mapNotNull null
            if (isImage(attachment.mimeType, name)) {
                ShareTurnSegment(
                    role = "user",
                    kind = ShareTurnSegmentKind.IMAGE,
                    text = name,
                    media = ShareMediaRef.Attachment(
                        messageId = block.id,
                        attachmentId = attachment.id,
                        fileName = name,
                        mimeType = attachment.mimeType,
                        previewUrl = attachment.previewUrl,
                    ),
                )
            } else {
                ShareTurnSegment("user", ShareTurnSegmentKind.FILE, name)
            }
        }

    /** Generated media: a picture when the mime says so, else a file row. */
    private fun generatedSegments(block: GeneratedImageBlock): List<ShareTurnSegment> {
        val name = block.fileName.trim()
        if (name.isEmpty()) return emptyList()
        val image = isImage(block.mimeType, name)
        return listOf(
            ShareTurnSegment(
                role = "assistant",
                kind = if (image) ShareTurnSegmentKind.IMAGE else ShareTurnSegmentKind.FILE,
                text = name,
                media = if (image) ShareMediaRef.Generated(block.imageId, name, block.mimeType) else null,
            ),
        )
    }

    /**
     * Whether media of [mimeType] (falling back to the file name's extension)
     * is a picture the card can draw.
     */
    private fun isImage(mimeType: String?, fileName: String): Boolean {
        val mime = mimeType?.trim()?.lowercase().orEmpty()
        if (mime.startsWith("image/")) return true
        if (mime.isNotEmpty()) return false
        return IMAGE_EXTENSIONS.any { fileName.lowercase().endsWith(it) }
    }

    private val IMAGE_EXTENSIONS = setOf(".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".heic", ".heif")

    private fun textSegment(role: String, text: String): ShareTurnSegment? =
        if (text.isEmpty()) null else ShareTurnSegment(role, ShareTurnSegmentKind.TEXT, text)

    /** Review cards enter the card as their explanation plus findings. */
    private fun codexReviewText(review: CodexReview): String = buildString {
        review.overallExplanation?.trim()?.takeIf { it.isNotEmpty() }?.let {
            append(it)
            append("\n\n")
        }
        review.findings.forEach { finding ->
            finding.title.trim().takeIf { it.isNotEmpty() }?.let {
                append("■ ")
                append(it)
                append("\n")
            }
            finding.body.trim().takeIf { it.isNotEmpty() }?.let {
                append(it)
                append("\n\n")
            }
        }
    }.trim()
}
