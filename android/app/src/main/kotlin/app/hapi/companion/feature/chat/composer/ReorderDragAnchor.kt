package app.hapi.companion.feature.chat.composer

/**
 * Drag-to-reorder anchor for the attachment tray ([ChatComposer]): the slot
 * the dragged chip currently occupies, tracked at issue time, plus the
 * crossing guard that decides when a move is issued.
 *
 * The dragged chip's index must NOT be re-read from the LazyRow layout on
 * every drag event: the layout lags a just-issued
 * [app.hapi.companion.feature.chat.attachments.ComposerAttachments.move] by
 * a frame (StateFlow pipeline + recomposition), so back-to-back events over
 * the same slot would both see the stale pre-move order and fire the same
 * move twice — the second firing lands on the already-moved list and moves
 * the displaced neighbor instead, i.e. the dragged chip immediately swaps
 * back. Tracking the anchor here makes consecutive same-slot events a no-op;
 * once the layout settles it agrees with the anchor.
 *
 * Index equality alone is not enough once chips have unequal widths.
 * Dragging a narrow chip A rightward into a wide neighbor B moves A after B,
 * which slides B LEFT into the range under the pointer. B now holds A's
 * previous index, so an index-only rule would issue the reverse move on the
 * very next event although the finger only moved right.
 *
 * Gating every move on the pointer crossing the target slot's midpoint in the
 * structural direction from [index] to `targetIndex` (`targetIndex > index` ⇒
 * `pointerX >= targetCentre`, `targetIndex < index` ⇒ `pointerX <= targetCentre`)
 * solves this with exact geometric hysteresis:
 *
 * - A rightward move `i → j` fires only once `pointerX >= targetCentre_before`.
 * - After relayout, every displaced chip `k < j` shifts left by `draggedWidth + gap`,
 *   so its new midpoint `targetCentre_after` is strictly less than `pointerX` by at
 *   least `draggedWidth + gap`. Thus a reverse move (`k < j`, needing
 *   `pointerX <= targetCentre_after`) cannot fire without a genuine retreat across
 *   the displaced chip's new midpoint — even across unequal widths, stationary/jitter
 *   pointer events, off-center grabs, or non-adjacent jumps.
 */
internal class ReorderDragAnchor {
    /** Current slot of the dragged chip; negative ⇒ no drag active. */
    var index: Int = -1
        private set

    val active: Boolean get() = index >= 0

    /** Long-press picked the chip at [startIndex]. */
    fun start(startIndex: Int) {
        index = startIndex
    }

    /** Drag ended or was cancelled. */
    fun reset() {
        index = -1
    }

    /**
     * The pointer at [pointerX] (main-axis row coordinate space) is over the
     * slot at [targetIndex], which spans `[targetStart, targetEnd)`: returns
     * the move to issue (`from` to `to`), or null when no move applies — no
     * drag active, the dragged chip already occupies that slot (stale-layout
     * guard), or [pointerX] has not crossed the target's midpoint in the
     * direction from [index] toward [targetIndex]. The anchor advances only
     * when a move is issued, so it always tracks where the tray holds the chip.
     */
    fun enterSlot(targetIndex: Int, targetStart: Int, targetEnd: Int, pointerX: Float): Pair<Int, Int>? {
        if (!active || targetIndex == index) return null
        val targetCentre = (targetStart + targetEnd) / 2f
        val crossed = if (targetIndex > index) pointerX >= targetCentre else pointerX <= targetCentre
        if (!crossed) return null
        val move = index to targetIndex
        index = targetIndex
        return move
    }
}
