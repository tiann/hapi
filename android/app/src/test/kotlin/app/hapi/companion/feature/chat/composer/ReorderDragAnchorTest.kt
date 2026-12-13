package app.hapi.companion.feature.chat.composer

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Tray order semantics of `ComposerAttachments.move` on a plain list. */
private fun <T> MutableList<T>.moveEntry(from: Int, to: Int) {
    val entry = removeAt(from)
    add(to, entry)
}

class ReorderDragAnchorTest {

    @Test
    fun `issue-time anchor suppresses the stale double-fire that swaps back`() {
        // Review repro: the pointer sits in slot 1 while the LazyRow layout
        // still shows the pre-move order, so the drag event right after the
        // move re-reports slot 1. The pre-fix `from` (re-derived from the
        // stale layout) fires move(0, 1) twice — the second lands on the
        // moved list and swaps the pair straight back.
        val naive = mutableListOf("a", "b", "c")
        listOf(1, 1).forEach { target -> naive.moveEntry(0, target) }
        assertEquals(listOf("a", "b", "c"), naive)

        // Anchored: equal-width slots [0,100)[100,200)[200,300); the same
        // event stream (and a third stale re-report) issues exactly one move.
        val anchored = mutableListOf("a", "b", "c")
        val anchor = ReorderDragAnchor().apply { start(0) }
        listOf(150f, 150f, 150f).forEach { x ->
            anchor.enterSlot(targetIndex = 1, targetStart = 100, targetEnd = 200, pointerX = x)
                ?.let { (from, to) -> anchored.moveEntry(from, to) }
        }
        assertEquals(listOf("b", "a", "c"), anchored)
    }

    @Test
    fun `anchor tracks the new slot across a multi-slot drag`() {
        val tray = mutableListOf("a", "b", "c")
        val anchor = ReorderDragAnchor().apply { start(0) }

        assertEquals(0 to 1, anchor.enterSlot(1, 100, 200, 150f))
        assertEquals(1 to 2, anchor.enterSlot(2, 200, 300, 250f))

        tray.moveEntry(0, 1)
        tray.moveEntry(1, 2)
        assertEquals(listOf("b", "c", "a"), tray)
        assertEquals(2, anchor.index)
    }

    @Test
    fun `a real retreat crosses back and reorders again`() {
        // Hysteresis is geometric: dragging the finger back across the
        // previous slot's midpoint is a deliberate move and must issue the
        // reverse — only same-slot jitter (the stale double-fire) and
        // relayout (below) are suppressed.
        val anchor = ReorderDragAnchor().apply { start(0) }
        assertEquals(0 to 1, anchor.enterSlot(1, 100, 200, 180f))
        // Finger turns back (leftward) while still over slot 1, then crosses
        // slot 0's midpoint.
        assertNull(anchor.enterSlot(1, 100, 200, 120f))
        assertEquals(1 to 0, anchor.enterSlot(0, 0, 100, 40f))
    }

    @Test
    fun `unequal-width relayout with preceding chip and jitter does not reverse without retreat`() {
        // Review repro (bot 11-04): with a preceding visible chip P, a narrow
        // chip A dragged rightward into a wide neighbor B moves A after B,
        // sliding B LEFT under the pointer. Even with 1px leftward/rightward
        // pointer jitter while still over B, no reverse move fires until the
        // finger genuinely retreats past B's new midpoint.
        val row = RowGeometry(widths = listOf(80, 60, 200, 60), keys = listOf("p", "a", "b", "c"))
        val anchor = ReorderDragAnchor()
        val moves = mutableListOf<Pair<Int, Int>>()

        fun onDrag(x: Int) {
            val target = row.itemUnder(x) ?: return
            anchor.enterSlot(target.index, target.start, target.end, x.toFloat())?.let { (f, t) ->
                moves += f to t
                row.move(f, t)
            }
        }

        // Pickup on A (index 1, [80, 140)), travel right across B ([140, 340),
        // midpoint 240) with micro-jitter after the swap.
        anchor.start(1)
        for (x in listOf(150, 200, 250, 260, 259, 265, 270, 290, 310, 330)) onDrag(x)

        assertEquals(listOf(1 to 2), moves, "the move onto B must be issued exactly once")
        assertEquals(listOf("p", "b", "a", "c"), row.order, "A stays after B; no reverse without a retreat")
        assertEquals(2, anchor.index)

        // A genuine retreat across B's new midpoint ([80, 280) -> 180) reorders back.
        for (x in listOf(260, 220, 180, 170)) onDrag(x)
        assertEquals(listOf(1 to 2, 2 to 1), moves)
        assertEquals(listOf("p", "a", "b", "c"), row.order)
    }

    @Test
    fun `stationary pointer or reverse jitter before midpoint does not trigger a move`() {
        val anchor = ReorderDragAnchor().apply { start(1) }
        // Dragging slot 1 leftward onto slot 0 ([0, 100), midpoint 50) without
        // reaching 50: holding still or jittering right must not fire 1 -> 0.
        assertNull(anchor.enterSlot(0, 0, 100, 90f))
        assertNull(anchor.enterSlot(0, 0, 100, 90f))
        assertNull(anchor.enterSlot(0, 0, 100, 91f))
        assertEquals(1, anchor.index)

        // Crossing 50 leftward fires 1 -> 0.
        assertEquals(1 to 0, anchor.enterSlot(0, 0, 100, 50f))
        assertEquals(0, anchor.index)
    }

    @Test
    fun `non-adjacent jump over wide chips does not reverse after relayout`() {
        val row = RowGeometry(widths = listOf(60, 200, 200), keys = listOf("a", "b", "c"))
        val anchor = ReorderDragAnchor()
        val moves = mutableListOf<Pair<Int, Int>>()

        fun onDrag(x: Int) {
            val target = row.itemUnder(x) ?: return
            anchor.enterSlot(target.index, target.start, target.end, x.toFloat())?.let { (f, t) ->
                moves += f to t
                row.move(f, t)
            }
        }

        // Fast drag jumps straight past C's midpoint (360): [b(0..200), c(200..400), a(400..460)].
        // Subsequent rightward events over C (370..395) stay right of C's new midpoint (300).
        anchor.start(0)
        for (x in listOf(370, 380, 395, 420)) onDrag(x)

        assertEquals(listOf(0 to 2), moves)
        assertEquals(listOf("b", "c", "a"), row.order)
        assertEquals(2, anchor.index)
    }

    @Test
    fun `a move is only issued once the pointer crosses the target midpoint`() {
        val anchor = ReorderDragAnchor().apply { start(0) }
        // Over slot 1 (100..200) but the pointer is short of its midpoint (150).
        assertNull(anchor.enterSlot(1, 100, 200, 140f))
        assertEquals(0, anchor.index)
        assertEquals(0 to 1, anchor.enterSlot(1, 100, 200, 150f))
        assertEquals(1, anchor.index)
    }

    @Test
    fun `same slot and inactive anchor are no-ops`() {
        val anchor = ReorderDragAnchor()
        assertFalse(anchor.active)
        assertNull(anchor.enterSlot(0, 0, 100, 50f))

        anchor.start(1)
        assertTrue(anchor.active)
        assertNull(anchor.enterSlot(1, 100, 200, 150f))
        assertEquals(1, anchor.index)

        anchor.reset()
        assertFalse(anchor.active)
        assertNull(anchor.enterSlot(0, 0, 100, 50f))
    }

    /**
     * A LazyRow of keyed chips with fixed widths: moving an entry re-lays the
     * row out left-to-right in list order, exactly like the real tray.
     */
    private class RowGeometry(widths: List<Int>, keys: List<String>) {
        val order = keys.toMutableList()
        private val width = keys.zip(widths).toMap()
        private val start = mutableMapOf<String, Int>()

        init { relayout() }

        fun relayout() {
            var x = 0
            for (key in order) { start[key] = x; x += width.getValue(key) }
        }

        fun move(from: Int, to: Int) {
            order.add(to, order.removeAt(from))
            relayout()
        }

        fun itemUnder(x: Int): Slot? = order.withIndex().firstOrNull { (_, k) ->
            val s = start.getValue(k); x >= s && x < s + width.getValue(k)
        }?.let { (i, k) -> Slot(i, start.getValue(k), start.getValue(k) + width.getValue(k)) }
    }

    private data class Slot(val index: Int, val start: Int, val end: Int)
}
