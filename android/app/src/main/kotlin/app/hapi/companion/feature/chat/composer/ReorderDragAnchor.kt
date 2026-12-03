package app.hapi.companion.feature.chat.composer

/**
 * Drag-to-reorder anchor for the attachment tray ([ChatComposer]): the slot
 * the dragged chip currently occupies, tracked at issue time, plus the
 * guards that decide when a move is issued.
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
 * very next event although the finger only moved right. Two more guards:
 *
 * 1. The move is gated on a CROSSING — the dragged chip's projected centre
 *    (pointer minus the grab offset, plus half its own width, both fixed at
 *    pickup) must be past the target's centre in the drag direction.
 * 2. The neighbor a move just displaced (it took the dragged chip's old
 *    slot) is not a valid target again until the pointer has left its slot,
 *    so the relayout alone — which only moves slots, never the finger —
 *    cannot trigger the reverse.
 *
 * The drag direction is taken from the pointer's own travel between events,
 * never from slot geometry, so a relayout can never flip it.
 */
internal class ReorderDragAnchor {
    /** Current slot of the dragged chip; negative ⇒ no drag active. */
    var index: Int = -1
        private set

    val active: Boolean get() = index >= 0

    /** Pointer minus the dragged chip's leading edge, fixed at pickup. */
    private var grabOffset = 0f

    /** The dragged chip's own width, fixed at pickup. */
    private var draggedWidth = 0

    /** Pointer position at the previous event; gives the drag direction. */
    private var previousX = 0f

    /** Slot the last move's displaced neighbor moved into; negative ⇒ none. */
    private var displacedSlot = -1
    /** Direction of the move that set [displacedSlot]. */
    private var movedRightward = true

    /**
     * Long-press picked the chip at [startIndex], whose row span is
     * `[chipStart, chipStart + chipWidth)`, with the pointer at [pointerX].
     */
    fun start(startIndex: Int, chipStart: Int, chipWidth: Int, pointerX: Float) {
        index = startIndex
        grabOffset = pointerX - chipStart
        draggedWidth = chipWidth
        previousX = pointerX
        displacedSlot = -1
        movedRightward = true
    }

    /** Drag ended or was cancelled. */
    fun reset() {
        index = -1
    }

    /** Where the dragged chip's centre sits if the pointer is at [pointerX]. */
    private fun projectedCentre(pointerX: Float) = pointerX - grabOffset + draggedWidth / 2f

    /**
     * The pointer at [pointerX] (row coordinate space) is over the slot at
     * [targetIndex], which spans `[targetStart, targetEnd)`: the move to
     * issue (`from` to `to`), or null when no move applies — no drag active,
     * the dragged chip already occupies that slot (the stale-layout guard),
     * the target is the neighbor the last move just displaced (guard 2), or
     * the projected centre has not crossed the target's centre in the drag
     * direction (guard 1). The anchor advances to the new slot only when a
     * move is issued, so it always tracks where the tray now holds the chip.
     */
    fun enterSlot(targetIndex: Int, targetStart: Int, targetEnd: Int, pointerX: Float): Pair<Int, Int>? {
        if (!active || targetIndex == index) return null
        val rightward = pointerX >= previousX
        previousX = pointerX
        // The displaced neighbor stays an invalid target while the finger keeps
        // travelling the way the move went (a relayout can only ever keep it
        // under the pointer); the finger turning back — or leaving its slot —
        // re-arms it, so a genuine retreat still reorders.
        if (displacedSlot >= 0 && (targetIndex != displacedSlot || rightward != movedRightward)) {
            displacedSlot = -1
        }
        if (targetIndex == displacedSlot) return null
        val centre = projectedCentre(pointerX)
        val targetCentre = (targetStart + targetEnd) / 2f
        val crossed = if (rightward) centre >= targetCentre else centre <= targetCentre
        if (!crossed) return null
        val move = index to targetIndex
        // The neighbor at the target slot slides into the dragged chip's old
        // slot on an adjacent move — the only case where it lands under the
        // pointer; a longer jump does not put it there.
        if (targetIndex - index == 1 || index - targetIndex == 1) {
            displacedSlot = index
            movedRightward = rightward
        } else {
            displacedSlot = -1
        }
        index = targetIndex
        return move
    }
}
