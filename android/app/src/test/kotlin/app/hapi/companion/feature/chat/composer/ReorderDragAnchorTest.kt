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
        val anchor = ReorderDragAnchor().apply { start(0, chipStart = 0, chipWidth = 100, pointerX = 50f) }
        listOf(150f, 150f, 150f).forEach { x ->
            anchor.enterSlot(targetIndex = 1, targetStart = 100, targetEnd = 200, pointerX = x)
                ?.let { (from, to) -> anchored.moveEntry(from, to) }
        }
        assertEquals(listOf("b", "a", "c"), anchored)
    }

    @Test
    fun `anchor tracks the new slot across a multi-slot drag`() {
        val tray = mutableListOf("a", "b", "c")
        val anchor = ReorderDragAnchor().apply { start(0, chipStart = 0, chipWidth = 100, pointerX = 50f) }

        assertEquals(0 to 1, anchor.enterSlot(1, 100, 200, 150f))
        assertEquals(1 to 2, anchor.enterSlot(2, 200, 300, 250f))

        tray.moveEntry(0, 1)
        tray.moveEntry(1, 2)
        assertEquals(listOf("b", "c", "a"), tray)
        assertEquals(2, anchor.index)
    }

    @Test
    fun `a real retreat crosses back and reorders again`() {
        // Hysteresis is one-directional: dragging the finger back across the
        // previous slot's midpoint is a deliberate move and must issue the
        // reverse — only same-slot jitter (the stale double-fire) and the
        // relayout (below) are suppressed.
        val anchor = ReorderDragAnchor().apply { start(0, chipStart = 0, chipWidth = 100, pointerX = 50f) }
        assertEquals(0 to 1, anchor.enterSlot(1, 100, 200, 180f))
        // Finger turns back (leftward) while still over slot 1: the displaced
        // neighbor is re-armed, and crossing its midpoint reorders again.
        assertNull(anchor.enterSlot(1, 100, 200, 120f))
        assertEquals(1 to 0, anchor.enterSlot(0, 0, 100, 40f))
    }

    @Test
    fun `unequal-width relayout does not reverse a move without a retreat`() {
        // Review repro (bot 11-04): a narrow chip A dragged rightward into a
        // wide neighbor B. Moving A after B slides B LEFT under the pointer;
        // B now holds A's previous index, so an index-only anchor would issue
        // the reverse move on the very next event even though the finger only
        // ever moved RIGHT.
        val row = RowGeometry(widths = listOf(60, 200, 60), keys = listOf("a", "b", "c"))
        val anchor = ReorderDragAnchor()
        val moves = mutableListOf<Pair<Int, Int>>()

        fun onDrag(x: Int) {
            val dragged = row.slotOf("a")
            val target = row.itemUnder(x) ?: return
            anchor.enterSlot(target.index, target.start, target.end, x.toFloat())?.let { (f, t) ->
                moves += f to t
                row.move(f, t)
            }
        }

        // Pickup at x=30 on A, travel right to x=250 without ever retreating.
        anchor.start(0, chipStart = 0, chipWidth = 60, pointerX = 30f)
        for (x in listOf(70, 120, 170, 180, 190, 200, 210, 220, 230, 240, 250)) onDrag(x)

        assertEquals(listOf(0 to 1), moves, "the move onto B must be issued exactly once")
        assertEquals(listOf("b", "a", "c"), row.order, "A stays after B; no reverse without a retreat")
        assertEquals(1, anchor.index)

        // A genuine retreat (finger back over B's midpoint) reorders back.
        for (x in listOf(200, 150, 100, 90)) onDrag(x)
        assertEquals(listOf(0 to 1, 1 to 0), moves)
        assertEquals(listOf("a", "b", "c"), row.order)
    }

    @Test
    fun `a move is only issued once the projected centre crosses the target midpoint`() {
        val anchor = ReorderDragAnchor().apply { start(0, chipStart = 0, chipWidth = 60, pointerX = 30f) }
        // Over slot 1 (100..200) but the projected chip centre (x) is short
        // of its midpoint (150).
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

        anchor.start(1, chipStart = 100, chipWidth = 100, pointerX = 150f)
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

        fun slotOf(key: String): Slot {
            val i = order.indexOf(key)
            return Slot(i, start.getValue(key), start.getValue(key) + width.getValue(key))
        }
    }

    private data class Slot(val index: Int, val start: Int, val end: Int)
}
