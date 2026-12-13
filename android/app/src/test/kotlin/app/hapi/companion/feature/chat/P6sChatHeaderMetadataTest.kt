package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6s D — the conversation header on a screen with the room: from `600dp` it
 * draws its whole metadata row (every item switched on and known, in the web's
 * order) instead of the phone's one item, and the row it grows into moves the
 * viewport — never the thread's own padding.
 */
class P6sChatHeaderMetadataTest {
    private fun item(kind: HeaderSecondary.Kind, value: String? = null, at: Long? = null) =
        HeaderSecondary(kind, value, at)

    private fun everything(): List<HeaderSecondary> = listOf(
        item(HeaderSecondary.Kind.WORKTREE, "fix/insets"),
        item(HeaderSecondary.Kind.MACHINE, "Beef box"),
        item(HeaderSecondary.Kind.PROJECT, "github/hapi"),
        item(HeaderSecondary.Kind.MODEL, "Opus"),
        item(HeaderSecondary.Kind.LAST_ACTIVE, at = 1_700_000_000_000),
    )

    @Test
    fun `a wide screen shows the whole row in the web's order`() {
        val row = selectHeaderSecondaryRow(everything())
        assertEquals(
            listOf(
                HeaderSecondary.Kind.PROJECT,
                HeaderSecondary.Kind.MACHINE,
                HeaderSecondary.Kind.LAST_ACTIVE,
                HeaderSecondary.Kind.MODEL,
                HeaderSecondary.Kind.WORKTREE,
            ),
            row.map { it.kind },
        )
    }

    @Test
    fun `one item per kind even when the same item arrives twice`() {
        val row = selectHeaderSecondaryRow(everything() + item(HeaderSecondary.Kind.PROJECT, "github/hapi"))
        assertEquals(HeaderSecondary.Kind.entries.count { kind -> row.any { it.kind == kind } }, row.size)
        assertEquals("github/hapi", row.first().value)
    }

    @Test
    fun `the break is at six hundred dp`() {
        assertEquals(listOf(HeaderSecondary.Kind.PROJECT), headerSecondaryForWidth(everything(), 390f).map { it.kind })
        assertEquals(1, headerSecondaryForWidth(everything(), 599f).size)
        assertEquals(5, headerSecondaryForWidth(everything(), HEADER_WIDE_MIN_DP).size)
        assertEquals(5, headerSecondaryForWidth(everything(), 900f).size)
    }

    @Test
    fun `a narrow screen keeps exactly the item the phone rule picks`() {
        assertEquals(
            listOf(selectHeaderSecondary(everything())),
            headerSecondaryForWidth(everything(), 360f),
        )
    }

    @Test
    fun `nothing known draws nothing on either screen`() {
        assertTrue(headerSecondaryForWidth(emptyList(), 900f).isEmpty())
        assertTrue(headerSecondaryForWidth(emptyList(), 360f).isEmpty())
        assertNull(selectHeaderSecondary(emptyList()))
    }

    @Test
    fun `a header that grew takes its pixels out of the scroll, not the padding`() {
        // A reader in history keeps the row they were on…
        assertEquals(24f, headerGrowthCompensation(oldHeightPx = 64, newHeightPx = 88, followsTail = false))
        assertEquals(-24f, headerGrowthCompensation(oldHeightPx = 88, newHeightPx = 64, followsTail = false))
        // …a reader at the tail is already following it, and a first measure is not a change.
        assertEquals(0f, headerGrowthCompensation(oldHeightPx = 64, newHeightPx = 88, followsTail = true))
        assertEquals(0f, headerGrowthCompensation(oldHeightPx = 0, newHeightPx = 88, followsTail = false))
    }

    @Test
    fun `the thread's own padding is the same whatever the header measures`() {
        // Web `p-3`: the header's height moves the viewport's top; it never eats
        // into the first row's 12dp, on a phone or on a wide screen.
        assertEquals(12, TRANSCRIPT_VERTICAL_PADDING_DP)
    }
}
