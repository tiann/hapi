package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The chat header's second line and the stopped session's notice, as the web
 * decides them: which one item follows the agent
 * (`selectMobileSessionHeaderSecondary`), how its text is made, and which
 * notice a stopped session gets (`inactiveSessionBannerKey`).
 */
class ChatHeaderMetadataTest {
    private fun item(kind: HeaderSecondary.Kind, value: String? = null, at: Long? = null) = HeaderSecondary(kind, value, at)

    @Test
    fun `the first item in the web's phone order wins`() {
        // Given out of order: the worktree, then the machine, then the project.
        val picked = selectHeaderSecondary(
            listOf(
                item(HeaderSecondary.Kind.WORKTREE, "fix/insets"),
                item(HeaderSecondary.Kind.MACHINE, "Beef box"),
                item(HeaderSecondary.Kind.PROJECT, "github/hapi"),
            ),
        )
        assertEquals(HeaderSecondary.Kind.PROJECT, picked?.kind)
    }

    @Test
    fun `the order is the web's`() {
        // Each item alone wins over everything after it.
        val order = listOf(
            HeaderSecondary.Kind.PROJECT, HeaderSecondary.Kind.MACHINE, HeaderSecondary.Kind.LAST_ACTIVE,
            HeaderSecondary.Kind.MODEL, HeaderSecondary.Kind.REASONING, HeaderSecondary.Kind.FAST_MODE,
            HeaderSecondary.Kind.CREATED_AT, HeaderSecondary.Kind.UPDATED_AT, HeaderSecondary.Kind.WORKTREE,
        )
        for ((index, kind) in order.withIndex()) {
            val rest = order.drop(index + 1).map { item(it, "x") }
            assertEquals(kind, selectHeaderSecondary(listOf(item(kind, "x")) + rest)?.kind)
        }
    }

    @Test
    fun `nothing known means nothing shown`() {
        assertNull(selectHeaderSecondary(emptyList()))
    }

    @Test
    fun `a model is named by its label when it has one`() {
        assertEquals("Opus", sessionModelLabel("opus"))
        assertEquals("claude-whatever-9", sessionModelLabel("  claude-whatever-9 "))
        assertNull(sessionModelLabel("   "))
        assertNull(sessionModelLabel(null))
    }

    @Test
    fun `the effort field follows the flavor`() {
        // Codex, OpenCode, DSH and Hermes publish `modelReasoningEffort`.
        assertEquals("high", headerReasoningEffort("codex", " high ", "low"))
        assertEquals("high", headerReasoningEffort("hermes", "high", "low"))
        // Claude reads `effort`, whatever a stray `modelReasoningEffort` says.
        assertEquals("low", headerReasoningEffort("claude", "high", "low"))
        assertNull(headerReasoningEffort("claude", "high", null))
        // No effort axis: nothing.
        assertNull(headerReasoningEffort("gemini", "high", "low"))
        // Blank is unknown.
        assertNull(headerReasoningEffort("codex", "  ", null))
    }

    @Test
    fun `the effort label is lowercase with its word in front`() {
        assertEquals("effort high", reasoningLabel(" High ", showLabels = true))
        assertEquals("high", reasoningLabel("HIGH", showLabels = false))
        assertEquals("effort default", reasoningLabel(null, showLabels = true))
        assertEquals("default", reasoningLabel("default", showLabels = false))
    }

    @Test
    fun `a live session has no notice`() {
        assertNull(inactiveSessionBanner(active = true, archived = false, canResume = true))
        assertNull(inactiveSessionBanner(active = true, archived = true, canResume = false))
    }

    @Test
    fun `a stopped session is told whether a message brings it back`() {
        assertEquals(InactiveSessionBanner.DISCONNECTED_RESUME, inactiveSessionBanner(false, archived = false, canResume = true))
        assertEquals(InactiveSessionBanner.DISCONNECTED, inactiveSessionBanner(false, archived = false, canResume = false))
    }

    @Test
    fun `an archived session is told about the archive`() {
        assertEquals(InactiveSessionBanner.AUTO_RESUME, inactiveSessionBanner(false, archived = true, canResume = true))
        assertEquals(InactiveSessionBanner.CANNOT_RESUME, inactiveSessionBanner(false, archived = true, canResume = false))
    }

    @Test
    fun `a re-checked stopped session says it is checking the connection`() {
        // Web `sessionResume.ts:77-83`: `checking` comes before every other stop
        // verdict, because the read is exactly the question of whether the
        // archived/disconnected copy still holds.
        assertEquals(InactiveSessionBanner.CHECKING, inactiveSessionBanner(false, archived = false, canResume = true, checking = true))
        assertEquals(InactiveSessionBanner.CHECKING, inactiveSessionBanner(false, archived = false, canResume = false, checking = true))
        assertEquals(InactiveSessionBanner.CHECKING, inactiveSessionBanner(false, archived = true, canResume = false, checking = true))
    }

    @Test
    fun `a live session stays quiet even while it is read again`() {
        assertNull(inactiveSessionBanner(active = true, archived = false, canResume = true, checking = true))
    }

    @Test
    fun `a model's stored encoding is not what the header shows`() {
        // Web `sessionModelLabel.ts`: the value is read for the model it names
        // first — dsh stores its own (route, model) pair, a Claude session sits on
        // a catalog value (`src_…:model`) until its process claims it — and only
        // then looked up for a friendly label. The encoding itself is never shown.
        assertEquals("made-up-model", sessionModelLabel("""["hapi-0a1b2c3d","made-up-model"]"""))
        assertEquals("made-up-model", sessionModelLabel("""["deepseek-official","made-up-model"]"""))
        assertEquals("made-up-model", sessionModelLabel("src_0a1b2c3d:made-up-model"))
        // A known alias behind the prefix gets its label, as a bare alias does.
        assertEquals("Opus", sessionModelLabel("src_0a1b2c3d:opus"))
        assertEquals("Opus", sessionModelLabel("opus"))
        // A value that only looks like an encoding is shown as it is.
        assertEquals("""["only-one"]""", sessionModelLabel("""["only-one"]"""))
        assertEquals("src_NOTANID:made-up-model", sessionModelLabel("src_NOTANID:made-up-model"))
        assertEquals("made-up-model[1m]", sessionModelLabel("made-up-model[1m]"))
        assertNull(sessionModelLabel("   "))
        assertNull(sessionModelLabel(null))
    }
}
