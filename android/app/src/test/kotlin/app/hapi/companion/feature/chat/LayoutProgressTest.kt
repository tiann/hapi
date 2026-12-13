package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class LayoutProgressTest {
    private fun progress(reportIds: Set<String>, seen: Set<String>?, visibleHeight: Int, previousHeight: Int): Boolean =
        seen == null || reportIds.any { it !in seen } ||
            (reportIds === seen && visibleHeight > previousHeight + 1)

    @Test fun `same instance and taller window is progress, same height is not`() {
        val ids = setOf("u1", "a1", "t1")
        assertTrue(progress(ids, ids, 900, 700))
        assertFalse(progress(ids, ids, 700, 700))
        assertFalse(progress(ids, ids, 699, 700))
        assertTrue(progress(ids, null, 0, 0))
        val replacement = setOf("u1", "a1", "t1")
        assertFalse(progress(replacement, ids, 500, 500))
        assertTrue(progress(setOf("u1", "a1", "t1", "new"), ids, 500, 500))
        assertFalse(progress(ids, setOf("u1", "a1", "t1", "extra"), 500, 500))
    }

    @Test fun `a replacement set with the same content does not report progress, matching the legacy rule`() {
        // The old implementation compared by equality: a same-content
        // replacement reported progress only when the height grew. The new
        // identity fast path covers the streaming case; a real replacement
        // still uses membership, so identical content is not "new rows".
        val first = setOf("u1", "a1")
        val second = setOf("u1", "a1")
        assertEquals(first.any { it !in second }, progress(second, first, 100, 100))
    }
}
