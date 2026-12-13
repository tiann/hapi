package app.hapi.companion.feature.chat.share

import android.graphics.Bitmap
import kotlin.coroutines.cancellation.CancellationException

/**
 * One formula the shared card needs a picture of (A).
 *
 * [key] is the identity the content layer stamped on the block or run — the
 * layout and the renderer both look the rendered bitmap up by it, so the same
 * formula written twice renders once. [latex] is the source the card falls
 * back to when no bitmap arrives, and [display] tells the renderer whether the
 * formula was written as display math (`$$…$$`) or inline (`\(…\)`).
 */
internal data class ShareCardMathRequest(
    val key: String,
    val latex: String,
    val display: Boolean,
)

/**
 * Math on the shared card, the way pictures work (A): the content layer keys
 * every formula, the dialog renders those keys before layout, and the layout
 * places whatever came back — a formula with no bitmap simply prints its
 * source, so a WebView that never answers cannot break a card.
 *
 * Everything here except [hasInk] is plain Kotlin and unit-tested on the JVM;
 * the renderer itself is injected ([resolve]), so tests never need a WebView.
 */
internal object ShareCardMath {

    /** Prefix every formula key carries, so a picture key can never collide. */
    const val KEY_PREFIX: String = "math:"

    /** Alpha above which a pixel counts as ink rather than a transparent margin. */
    private const val INK_ALPHA_THRESHOLD = 0x08

    /**
     * How long the dialog may spend on *all* formulas of one card before it
     * stops asking and lets the rest fall back to their source — a turn with a
     * dozen formulas must not hold the preview hostage.
     */
    const val BATCH_BUDGET_MS: Long = 6_000L

    /**
     * Stable key for one formula: its source text and whether it is display
     * math decide it. `String.hashCode` is specified by the JDK, so the same
     * card laid out twice asks for the same keys.
     */
    fun keyFor(latex: String, display: Boolean): String =
        KEY_PREFIX + (if (display) "d" else "i") + Integer.toHexString(latex.trim().hashCode())

    /**
     * Every formula the card will draw, in reading order and deduplicated by
     * key: display math as its own block, inline math from prose and table
     * cells. Runs without a key (plain text) contribute nothing.
     */
    fun requestsOf(segments: List<ShareTurnSegment>): List<ShareCardMathRequest> {
        val out = LinkedHashMap<String, ShareCardMathRequest>()
        for (segment in segments) {
            for (block in ShareCardMarkdown.blocksFor(segment)) {
                when (block) {
                    is ShareContentBlock.Math -> out.putIfAbsent(
                        block.key,
                        ShareCardMathRequest(block.key, block.latex, display = true),
                    )

                    is ShareContentBlock.Prose -> collectInline(block.runs, out)
                    is ShareContentBlock.Table -> {
                        block.header.forEach { collectInline(it, out) }
                        block.rows.forEach { row -> row.forEach { collectInline(it, out) } }
                    }

                    is ShareContentBlock.Code, is ShareContentBlock.Picture,
                    is ShareContentBlock.Mermaid,
                    -> Unit
                }
            }
        }
        return out.values.toList()
    }

    private fun collectInline(
        runs: List<ShareInlineRun>,
        out: MutableMap<String, ShareCardMathRequest>,
    ) {
        for (run in runs) {
            val key = run.mathKey ?: continue
            out.putIfAbsent(key, ShareCardMathRequest(key, run.text.trim(), display = false))
        }
    }

    /**
     * Render [requests] through [renderer]. A missing renderer, a throw, a
     * cancellation-safe failure or a blank capture all leave the key out of the
     * map — which the layout reads as "print the source instead" (A). Nothing
     * here propagates an exception: a formula is never worth a broken card.
     */
    suspend fun resolve(
        requests: List<ShareCardMathRequest>,
        renderer: (suspend (ShareCardMathRequest) -> Bitmap?)? = null,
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

    /**
     * [bitmap] cut down to the box its ink actually occupies, or null when it
     * carries none.
     *
     * The capture is as wide as the card, and a formula is not: an inline one
     * would otherwise be laid out (and drawn) as a full-width picture, and a
     * display one would be padded with invisible margins. Cropping to the ink
     * gives the formula its own aspect ratio — which is what the layout needs —
     * and doubles as the "did the renderer paint anything" check: a WebView
     * that never painted hands back a blank capture, which crops to null and
     * sends the card to the LaTeX fallback.
     */
    fun cropToInk(bitmap: Bitmap, alphaThreshold: Int = INK_ALPHA_THRESHOLD): Bitmap? {
        val width = bitmap.width
        val height = bitmap.height
        if (width <= 0 || height <= 0) return null
        val pixels = IntArray(width * height)
        bitmap.getPixels(pixels, 0, width, 0, 0, width, height)
        var left = width
        var top = height
        var right = -1
        var bottom = -1
        for (y in 0 until height) {
            val rowStart = y * width
            for (x in 0 until width) {
                if (pixels[rowStart + x] ushr 24 <= alphaThreshold) continue
                if (x < left) left = x
                if (x > right) right = x
                if (y < top) top = y
                if (y > bottom) bottom = y
            }
        }
        if (right < left || bottom < top) return null
        if (left == 0 && top == 0 && right == width - 1 && bottom == height - 1) return bitmap
        return Bitmap.createBitmap(bitmap, left, top, right - left + 1, bottom - top + 1)
    }
}
