package app.hapi.companion.feature.home

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The wide workspace's rail widths as the web's `useSidebarResize` keeps them:
 * each rail inside its own range (280–600 for the session list, 320–900 for the
 * files panel), the two breakpoint pairs as the untouched default, and the
 * content floor that shrinks the rails rather than the page when a stored width
 * no longer fits (crossing the 840dp breakpoint with a 900dp panel).
 */
class WidePaneWidthsTest {

    @Test
    fun `each rail keeps to its own range`() {
        assertEquals(WIDE_SIDEBAR_RESIZE_MIN_DP, clampWidePaneWidth(WidePaneSide.SIDEBAR, 100))
        assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, clampWidePaneWidth(WidePaneSide.SIDEBAR, 5000))
        assertEquals(420, clampWidePaneWidth(WidePaneSide.SIDEBAR, 420))

        assertEquals(WIDE_FILES_PANEL_RESIZE_MIN_DP, clampWidePaneWidth(WidePaneSide.FILES_PANEL, 1))
        assertEquals(WIDE_FILES_PANEL_RESIZE_MAX_DP, clampWidePaneWidth(WidePaneSide.FILES_PANEL, 5000))
        assertEquals(480, clampWidePaneWidth(WidePaneSide.FILES_PANEL, 480))
    }

    @Test
    fun `an untouched rail is the breakpoint pair the layout always drew`() {
        assertEquals(320, defaultWidePaneWidth(WidePaneSide.SIDEBAR, 960))
        assertEquals(360, defaultWidePaneWidth(WidePaneSide.SIDEBAR, 1280))
        assertEquals(360, defaultWidePaneWidth(WidePaneSide.FILES_PANEL, 1200))
        assertEquals(420, defaultWidePaneWidth(WidePaneSide.FILES_PANEL, 1440))
        // The same numbers the fixed pair hands out, in dp as an Int.
        assertEquals(wideSidebarWidth(960).value.toInt(), defaultWidePaneWidth(WidePaneSide.SIDEBAR, 960))
        assertEquals(wideFilesPanelWidth(1440).value.toInt(), defaultWidePaneWidth(WidePaneSide.FILES_PANEL, 1440))
    }

    @Test
    fun `widths that fit are left where the finger put them`() {
        assertEquals(WidePaneWidths(600, 900), reclampWidePaneWidths(1900, 600, 900, panelShown = true))
        assertEquals(WidePaneWidths(600, 0), reclampWidePaneWidths(1200, 600, 900, panelShown = false))
        assertEquals(WidePaneWidths(320, 360), reclampWidePaneWidths(1200, 320, 360, panelShown = true))
    }

    @Test
    fun `a row that cannot hold both rails shrinks the trailing one first`() {
        // 1280 keeps 1280 - 360 - 24 = 896dp for the rails: a 600 + 900 pair
        // gives up the panel down to its minimum, then the sidebar down to the
        // remainder — the routed page keeps its 360.
        val clamped = reclampWidePaneWidths(1280, 600, 900, panelShown = true)
        assertEquals(320, clamped.filesPanelDp, "the trailing rail gives way first")
        assertEquals(576, clamped.sidebarDp)
        assertEquals(360, 1280 - clamped.sidebarDp - clamped.filesPanelDp - 24)
    }

    @Test
    fun `crossing the 840 breakpoint re-clamps a stored width`() {
        // At the breakpoint the two minimums (280 + 320 + 24) are the floor and
        // the page takes what is left: 216, less than its own floor — the rails'
        // minimums are hard, the content floor is what a wider row would restore.
        val atBreakpoint = reclampWidePaneWidths(840, 600, 900, panelShown = true)
        assertEquals(280, atBreakpoint.sidebarDp)
        assertEquals(320, atBreakpoint.filesPanelDp)
        assertTrue(atBreakpoint.sidebarDp + atBreakpoint.filesPanelDp + 24 <= 840)

        // The stored widths were never rewritten: widening the window again is
        // the pair the user chose, not the pair the small window allowed.
        val restored = reclampWidePaneWidths(1900, 600, 900, panelShown = true)
        assertEquals(WidePaneWidths(600, 900), restored)
    }

    @Test
    fun `the state follows the finger and keeps the width once per gesture`() {
        val persisted = mutableListOf<Pair<WidePaneSide, Int>>()
        val widths = WidePaneWidthsState(onPersist = { side, widthDp -> persisted += side to widthDp })
        assertNull(widths.sidebarWidthDp, "nothing dragged yet: the breakpoint pair decides")

        widths.onDrag(WidePaneSide.SIDEBAR, 400)
        assertEquals(400, widths.sidebarWidthDp)
        assertTrue(persisted.isEmpty(), "a drag in progress writes nothing")

        widths.onDrag(WidePaneSide.SIDEBAR, 700)
        assertEquals(WIDE_SIDEBAR_RESIZE_MAX_DP, widths.sidebarWidthDp, "the drag stops at the rail's range")
        widths.onDragEnd(WidePaneSide.SIDEBAR, 700)
        assertEquals(listOf(WidePaneSide.SIDEBAR to WIDE_SIDEBAR_RESIZE_MAX_DP), persisted, "one write per gesture")
    }

    @Test
    fun `a width restored from the store is not written back`() {
        val persisted = mutableListOf<Pair<WidePaneSide, Int>>()
        val widths = WidePaneWidthsState(onPersist = { side, widthDp -> persisted += side to widthDp })
        widths.restore(WidePaneSide.FILES_PANEL, 480)
        assertEquals(480, widths.filesPanelWidthDp)
        assertTrue(persisted.isEmpty())
        widths.onDragEnd(WidePaneSide.FILES_PANEL, 500)
        assertEquals(listOf(WidePaneSide.FILES_PANEL to 500), persisted)
    }
}
