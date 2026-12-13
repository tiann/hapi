package app.hapi.companion.feature.chat.share

/**
 * Geometry of the share preview (B).
 *
 * The preview used to `Fit` the whole card into a 384 dp box, which squashed a
 * long question-and-answer turn into an unreadable strip. It now shows the card
 * **1:1 by screen width** inside a scrolling window: the card keeps its own
 * aspect ratio at exactly the width the dialog gives it, the window is as tall
 * as the card or as tall as the dialog may be (whichever is shorter), and the
 * reader scrolls the rest — both directions, since the window is the only
 * thing with a fixed size.
 *
 * All of it is plain arithmetic so the mapping a tap takes can be tested
 * without a device: the preview maps a tap through the same scale and scroll
 * offsets before it asks [ShareCard.imageAt] which picture is under the finger.
 */
internal object ShareCardPreviewGeometry {

    /** Tallest the preview window may get, in dp. */
    const val MAX_WINDOW_DP: Float = 384f

    /** Share of the window the preview may use on a short viewport. */
    const val VIEWPORT_FRACTION: Float = 0.6f

    /**
     * Height of the preview window: the old 384 dp cap, or three fifths of the
     * window on a device too short for it — never more than the viewport has.
     */
    fun windowHeightDp(viewportHeightDp: Float): Float {
        if (viewportHeightDp <= 0f) return MAX_WINDOW_DP
        return minOf(MAX_WINDOW_DP, viewportHeightDp * VIEWPORT_FRACTION)
    }

    /**
     * Scale the card bitmap is drawn at: one card pixel per box pixel across,
     * i.e. the card's width is the width the dialog offers it. Zero while the
     * box has not been measured yet.
     */
    fun scale(boxWidth: Float, cardWidth: Float): Float {
        if (boxWidth <= 0f || cardWidth <= 0f) return 0f
        return boxWidth / cardWidth
    }

    /** Height the card occupies at [scale]. */
    fun contentHeight(scale: Float, cardHeight: Float): Float {
        if (scale <= 0f || cardHeight <= 0f) return 0f
        return cardHeight * scale
    }

    /** True when the card is taller than its window, i.e. the reader must scroll. */
    fun scrollsVertically(contentHeightPx: Float, windowHeightPx: Float): Boolean =
        contentHeightPx > windowHeightPx + 0.5f

    /** A tap in the preview box → the card's own x coordinate. */
    fun cardX(x: Float, scrollX: Int, scale: Float): Float {
        if (scale <= 0f) return 0f
        return (x + scrollX) / scale
    }

    /** A tap in the preview box → the card's own y coordinate. */
    fun cardY(y: Float, scrollY: Int, scale: Float): Float {
        if (scale <= 0f) return 0f
        return (y + scrollY) / scale
    }
}
