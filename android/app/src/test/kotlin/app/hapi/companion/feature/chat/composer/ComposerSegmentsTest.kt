package app.hapi.companion.feature.chat.composer

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class ComposerSegmentsTest {
    private val a = ComposerSegments.session("12345678-first", "Peer")
    private val b = ComposerSegments.session("12345678-second", "Peer")

    @Test fun `wire carries full id and escaped title while mirror uses one unit per atom`() {
        val id = "peer/空 格?#(v2)"
        val segment = ComposerSegments.session(id, "  A [B] \\ C\nD  ")
        val segments = listOf(ComposerSegments.plain("see "), segment, ComposerSegments.plain(" now"))
        val wire = "see [A \\[B\\] \\\\ C D](/sessions/peer%2F%E7%A9%BA%20%E6%A0%BC%3F%23%28v2%29) now"
        assertEquals(wire, ComposerSegments.serialize(segments))
        assertEquals("see \uFFFC now", ComposerSegments.mirror(segments))
        assertEquals("see @A [B] \\ C D now", ComposerSegments.display(segments))
        assertEquals(segments, ComposerSegments.parse(wire))
    }

    @Test fun `parse respects shared path policy and leaves unrelated markdown alone`() {
        val source = "**bold** [website](https://example.test/sessions/abc) [file](/sessions/file.kt) " +
            "[bad](/sessions/%GG) [Peer](./app/sessions/abc%2Fdef)"
        val parsed = ComposerSegments.parse(source)
        assertEquals("abc/def", (parsed.last() as ComposerSegment.Session).id)
        assertEquals(source.substringBefore("[Peer]"), (parsed.first() as ComposerSegment.Text).text)
        assertEquals("[unresolved](/sessions/a?query)", ComposerSegments.serialize(ComposerSegments.parse("[unresolved](/sessions/a?query)")))
        assertEquals("[abcdefgh](/sessions/abcdefgh123)", ComposerSegments.sessionLink("abcdefgh123", "\t\n"))
        assertEquals("", ComposerSegments.sessionLink("  ", "orphan"))
    }

    @Test fun `title cap accounts for UTF16 units and complete grapheme clusters`() {
        val clusters = listOf("e\u0301", "😀", "🇨🇳", "👩🏽‍💻", "👨‍👩‍👧‍👦")
        for (cluster in clusters) {
            assertEquals("a".repeat(119), ComposerSegments.session("id", "a".repeat(119) + cluster + "z").title)
            val fitting = "a".repeat(120 - cluster.length) + cluster
            assertEquals(fitting, ComposerSegments.session("id", fitting + "z").title)
        }
    }

    @Test fun `active word replacement in the middle and non-session suggestions keep existing atoms`() {
        val start = ComposerSegments.fromSerialized("look [Peer](/sessions/12345678-first) at @seconD please", ComposerSelection(ComposerSegments.mirror(ComposerSegments.parse("look [Peer](/sessions/12345678-first) at @sec")).length))
        val picked = ComposerSegments.applySuggestion(start, b)
        assertEquals("look \uFFFC at \uFFFC please", picked.mirror)
        assertEquals("look [Peer](/sessions/12345678-first) at [Peer](/sessions/12345678-second) please", picked.text)
        assertEquals(ComposerSelection("look \uFFFC at \uFFFC".length), picked.selection)

        val slash = ComposerSegments.fromSerialized("[Peer](/sessions/12345678-first) /he rest", ComposerSelection(5))
        val command = ComposerSegments.applySuggestion(slash, ComposerSegments.plain("/help"))
        assertEquals("\uFFFC /help rest", command.mirror)
        assertEquals("[Peer](/sessions/12345678-first) /help rest", command.text)
        assertEquals(1, command.segments.count { it is ComposerSegment.Session })
    }

    @Test fun `reverse selection and identical adjacent mirror atoms delete the actual id`() {
        val both = listOf(a, b, ComposerSegments.plain("!"))
        val first = ComposerSegments.replaceText(both, 0, 1, "")
        val second = ComposerSegments.replaceText(both, 1, 2, "")
        assertEquals(first.mirror, second.mirror)
        assertEquals(b, first.segments.first())
        assertEquals(a, second.segments.first())
        val reversed = ComposerSegments.replace(both, ComposerSelection(2, 0), listOf(ComposerSegments.plain("X")))
        assertEquals("X!", reversed.text)
        assertEquals(ComposerSelection(1), reversed.selection)
        assertNull(Mentions.mentionQueryOf("@abc", 4, 1))
    }

    @Test fun `copy cut and paste use actual range instead of active word`() {
        val original = ComposerEdit(listOf(ComposerSegments.plain("before "), a, b, ComposerSegments.plain(" @word")), ComposerSelection(9, 7))
        assertEquals("[Peer](/sessions/12345678-first)[Peer](/sessions/12345678-second)", ComposerSegments.serializeSelection(original))
        val cut = ComposerSegments.replace(original.segments, original.selection, emptyList())
        assertEquals("before  @word", cut.mirror)
        val pasteAt = cut.copy(selection = ComposerSelection(cut.mirror.length - 2))
        val pasted = ComposerSegments.paste(pasteAt, ComposerSegments.serializeSelection(original)!!)
        assertEquals("before  @wo\uFFFC\uFFFCrd", pasted.mirror)
        assertEquals(listOf(a, b), pasted.segments.filterIsInstance<ComposerSegment.Session>())
        assertNull(ComposerSegments.serializeSelection(cut))
    }

    @Test fun `history keeps literal markdown distinct from atoms with the same wire`() {
        val literal = ComposerEdit(listOf(ComposerSegments.plain("[Peer](/sessions/12345678-first)")), ComposerSelection(4, 2))
        val atom = ComposerEdit(listOf(a), ComposerSelection(1))
        assertEquals(literal.text, atom.text)
        assertFalse(literal.segments == atom.segments)
        val history = ComposerUndoHistory()
        history.record(literal)
        assertEquals(literal, history.undo(atom))
        assertEquals(atom, history.redo(literal))
        assertEquals("[Peer](/sessions/12345678-first)\n[Peer](/sessions/12345678-second)",
            ComposerSegments.appendParagraph(literal, "[Peer](/sessions/12345678-second)", "\n").text)
        assertTrue(ComposerSegments.appendParagraph(literal, "new", "\n").segments.single() is ComposerSegment.Text)
    }

    @Test fun `display-space selection covers whole atom and preserves direction`() {
        val segments = listOf(ComposerSegments.plain("a "), a, ComposerSegments.plain(" b"))
        assertEquals(ComposerSelection(2, 3), ComposerSegments.mirrorSelection(segments, 3, 4))
        assertEquals(ComposerSelection(3, 2), ComposerSegments.mirrorSelection(segments, 4, 3))
        assertEquals(2, ComposerSegments.displayOffset(segments, 2))
        assertEquals(7, ComposerSegments.displayOffset(segments, 3))
    }

    @Test fun `stray replacement glyph from plain input never invents a mention`() {
        val edit = ComposerSegments.replaceText(listOf(a, b), 1, 2, "\uFFFC")
        assertEquals(listOf(a), edit.segments.filterIsInstance<ComposerSegment.Session>())
        assertEquals("[Peer](/sessions/12345678-first)\uFFFD", edit.text)
    }
}
