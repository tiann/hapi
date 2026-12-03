package app.hapi.companion.feature.chat.share

import app.hapi.protocol.chat.VisibleChatBlock
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext

/** What a share dialog captures when it opens: the turn's segments and their plain text. */
internal class ShareTurnCapture private constructor(
    val segments: List<ShareTurnSegment>,
    val plainText: String,
) {
    companion object {
        /**
         * Reads the turn anchored at [target] out of [blocks], once. The
         * dialog keeps the result for as long as it is open: the transcript
         * rebuilds its block list on every pipeline update, and sharing a
         * finished turn must not follow those updates.
         */
        fun open(target: VisibleChatBlock, blocks: List<VisibleChatBlock>): ShareTurnCapture {
            val selection = ShareTurnSelection.selectTurnBlocks(blocks, target)
            val segments = ShareTurnSelection.shareableSegments(selection)
            return ShareTurnCapture(segments, ShareTurnSelection.plainText(segments))
        }
    }
}

/**
 * Prepares one shared file off the main thread in three steps: [render]
 * lays out and rasterizes the card, [store] writes the file and returns it,
 * [finish] turns both into the caller's result.
 *
 * The steps are blocking, so a cancellation (the dialog was closed) cannot
 * interrupt them; it is noticed right after each one. When it lands after
 * [store], the staged file is deleted: nothing is left behind for a share
 * that never happens. [render] and [store] throw on failure; the caller
 * decides what that means to it.
 */
internal suspend fun <R, T> prepareStagedShare(
    io: CoroutineDispatcher = Dispatchers.IO,
    render: () -> R,
    store: (R) -> File,
    finish: (R, File) -> T,
): T {
    var staged: File? = null
    try {
        return withContext(io) {
            val rendered = render()
            coroutineContext.ensureActive()
            val file = store(rendered).also { staged = it }
            coroutineContext.ensureActive()
            finish(rendered, file)
        }
    } catch (cancelled: CancellationException) {
        staged?.delete()
        throw cancelled
    }
}
