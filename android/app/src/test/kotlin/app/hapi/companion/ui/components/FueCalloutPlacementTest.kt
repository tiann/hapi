package app.hapi.companion.ui.components

import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Where a first-sighting explainer lands (web `computeFueCalloutPlacement`,
 * `Fue.tsx`): above its affordance with 8px of air when the window has that
 * much above it, under it when it does not, its left edge on the affordance's
 * and pulled inside the window's margin either way.
 */
class FueCalloutPlacementTest {

    private val window = IntSize(width = 412, height = 915)
    private val panelWidth = 256
    private val panelHeight = 120

    @Test
    fun `room above puts the callout over the affordance`() {
        val anchor = IntRect(left = 100, top = 600, right = 136, bottom = 636)
        val placement = computeFueCalloutPlacement(anchor, panelWidth, panelHeight, window)
        assertTrue(placement.above)
        // 600 - 8 (gap) - 120 (panel).
        assertEquals(IntOffset(100, 472), placement.offset)
    }

    @Test
    fun `a header button near the top drops the callout under itself`() {
        val anchor = IntRect(left = 100, top = 40, right = 136, bottom = 76)
        val placement = computeFueCalloutPlacement(anchor, panelWidth, panelHeight, window)
        assertFalse(placement.above)
        // The affordance's bottom plus the gap.
        assertEquals(IntOffset(100, 84), placement.offset)
    }

    @Test
    fun `the panel never leaves the window at either edge`() {
        val leftEdge = computeFueCalloutPlacement(IntRect(0, 600, 36, 636), panelWidth, panelHeight, window)
        assertEquals(8, leftEdge.offset.x)
        val rightEdge = computeFueCalloutPlacement(IntRect(380, 600, 412, 636), panelWidth, panelHeight, window)
        // 412 - 256 - 8: flush against the right margin, not past it.
        assertEquals(148, rightEdge.offset.x)
    }

    @Test
    fun `a panel taller than the room below is pushed back inside the window`() {
        val short = IntSize(width = 320, height = 300)
        val tallPanel = 250
        val anchor = IntRect(left = 10, top = 100, right = 46, bottom = 136)
        val placement = computeFueCalloutPlacement(anchor, panelWidth, tallPanel, short)
        // No room above (84 < 250), and its own height does not fit below either:
        // it lands against the window's bottom margin rather than off-screen.
        assertFalse(placement.above)
        assertEquals(300 - 8 - tallPanel, placement.offset.y)
    }
}
