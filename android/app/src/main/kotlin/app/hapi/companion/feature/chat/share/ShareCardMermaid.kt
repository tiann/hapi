package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import kotlin.coroutines.cancellation.CancellationException

/**
 * One diagram the shared card needs a picture of (B/P6t).
 *
 * [key] is the identity the content layer stamped on the block, so the layout
 * and the renderer both look the rendered bitmap up by it and the same diagram
 * written twice renders once. [source] is the fence's own text: it is what gets
 * rendered, and what the card falls back to when no bitmap arrives.
 */
internal data class ShareCardMermaidRequest(
    val key: String,
    val source: String,
)

/**
 * Mermaid on the shared card, the way formulas and pictures work (A/D): the
 * content layer keys every `mermaid` fence, the dialog renders those keys
 * off-screen before layout through the same pipeline the formulas use, and the
 * layout places whatever came back — a diagram with no bitmap simply prints its
 * source as the code block the card always drew, so a renderer that never
 * answers (or a diagram mermaid rejects) cannot break a card.
 *
 * Everything here is plain Kotlin and unit-tested on the JVM; the renderer
 * itself is injected ([resolve]), so tests never need a WebView.
 */
internal object ShareCardMermaid {

    /** Prefix every diagram key carries, so a picture or formula key can never collide. */
    const val KEY_PREFIX: String = "mermaid:"

    /**
     * How long the dialog may spend on *all* diagrams of one card before it
     * stops asking and lets the rest fall back to their source — a turn with
     * several diagrams must not hold the preview hostage. Longer than the
     * formulas' budget: a diagram is a whole layout of mermaid's own.
     */
    const val BATCH_BUDGET_MS: Long = 8_000L

    /**
     * Stable key for one diagram: its source text decides it. `String.hashCode`
     * is specified by the JDK, so the same card laid out twice asks for the same
     * keys.
     */
    fun keyFor(source: String): String =
        KEY_PREFIX + Integer.toHexString(source.trim().hashCode())

    /**
     * Every diagram the card will draw, in reading order and deduplicated by
     * key. A fence that is not exactly `mermaid` contributes nothing (the web
     * dispatches on that exact key too).
     */
    fun requestsOf(segments: List<ShareTurnSegment>): List<ShareCardMermaidRequest> {
        val out = LinkedHashMap<String, ShareCardMermaidRequest>()
        for (segment in segments) {
            for (block in ShareCardMarkdown.blocksFor(segment)) {
                if (block !is ShareContentBlock.Mermaid) continue
                out.putIfAbsent(block.key, ShareCardMermaidRequest(block.key, block.source))
            }
        }
        return out.values.toList()
    }

    /**
     * Render [requests] through [renderer]. A missing renderer, a throw, a
     * cancellation-safe failure or a blank capture all leave the key out of the
     * map — which the layout reads as "print the source instead". Nothing here
     * propagates an exception: a diagram is never worth a broken card.
     */
    suspend fun resolve(
        requests: List<ShareCardMermaidRequest>,
        renderer: (suspend (ShareCardMermaidRequest) -> Bitmap?)? = null,
    ): Map<String, Bitmap> {
        if (requests.isEmpty() || renderer == null) return emptyMap()
        val out = LinkedHashMap<String, Bitmap>()
        for (request in requests) {
            val bitmap = try {
                renderer(request)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Throwable) {
                null
            }
            if (bitmap != null && bitmap.width > 0 && bitmap.height > 0) out[request.key] = bitmap
        }
        return out
    }
}
