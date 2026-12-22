package app.hapi.companion.feature.chat.share

import app.hapi.protocol.chat.VisibleChatBlock
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/**
 * Immutable snapshot captured when a share dialog opens: the turn's segments,
 * plain-text fallback, and frozen session header facts ([info], [title],
 * [caption], [footerText]).
 */
internal data class ShareTurnCapture(
    val segments: List<ShareTurnSegment>,
    val plainText: String,
    val info: ShareTurnSessionInfo? = null,
    val title: String = ShareTurnFileNames.FALLBACK_TITLE,
    val caption: List<String> = emptyList(),
    val footerText: String = ShareCardLayout.DEFAULT_FOOTER_TEXT,
) {
    companion object {
        /**
         * Reads the turn anchored at [target] out of [blocks] and freezes the
         * session header facts ([info], resolved [title], formatted [caption],
         * [footerText]), once. The dialog keeps this snapshot for as long as it
         * is open: the transcript rebuilds its block list and SSE updates
         * session metadata (title, model, relative timestamps) while a session
         * is running, and sharing a finished turn must not follow those updates.
         */
        fun open(
            target: VisibleChatBlock,
            blocks: List<VisibleChatBlock>,
            info: ShareTurnSessionInfo? = null,
            buildCaption: (ShareTurnSessionInfo) -> List<String> = { emptyList() },
            footerText: String = ShareCardLayout.DEFAULT_FOOTER_TEXT,
        ): ShareTurnCapture {
            val selection = ShareTurnSelection.selectTurnBlocks(blocks, target)
            val segments = ShareTurnSelection.shareableSegments(selection)
            val title = info?.title.orEmpty().ifEmpty { ShareTurnFileNames.FALLBACK_TITLE }
            val caption = info?.let(buildCaption).orEmpty().toList()
            return ShareTurnCapture(
                segments = segments,
                plainText = ShareTurnSelection.plainText(segments),
                info = info,
                title = title,
                caption = caption,
                footerText = footerText,
            )
        }
    }
}

/**
 * Prepares one shared file off the main thread in three steps: [render]
 * lays out and rasterizes the card, [store] writes the file and returns it,
 * [finish] turns both into the caller's result.
 *
 * The steps are blocking, so a cancellation (the dialog was closed) cannot
 * interrupt them; it is noticed right after each one. When cancellation or a
 * later error lands after [render] or [store], [releaseRendered] /
 * [releaseFinished] clean up any unhanded resources and any staged file is
 * deleted so nothing is left behind for a share that never completes.
 */
internal suspend fun <R, T> prepareStagedShare(
    io: CoroutineDispatcher = Dispatchers.IO,
    render: () -> R,
    store: (R) -> File,
    finish: (R, File) -> T,
    releaseRendered: (R) -> Unit = {},
    releaseFinished: (T) -> Unit = {},
): T {
    var staged: File? = null
    var rendered: R? = null
    var hasRendered = false
    var finished: T? = null
    var hasFinished = false
    try {
        return withContext(io) {
            val r = render().also {
                rendered = it
                hasRendered = true
            }
            coroutineContext.ensureActive()
            val file = store(r).also { staged = it }
            coroutineContext.ensureActive()
            finish(r, file).also {
                // Ownership of `r` passed to `finish` (which either reused or released it).
                hasRendered = false
                rendered = null
                finished = it
                hasFinished = true
            }
        }
    } catch (failure: Throwable) {
        if (hasRendered) {
            @Suppress("UNCHECKED_CAST")
            runCatching { releaseRendered(rendered as R) }
        }
        if (hasFinished) {
            @Suppress("UNCHECKED_CAST")
            runCatching { releaseFinished(finished as T) }
        }
        staged?.delete()
        throw failure
    }
}
