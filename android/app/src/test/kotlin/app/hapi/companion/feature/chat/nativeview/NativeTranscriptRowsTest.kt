package app.hapi.companion.feature.chat.nativeview

import app.hapi.companion.feature.chat.TranscriptLink
import app.hapi.companion.feature.chat.TranscriptLinkTarget
import app.hapi.companion.feature.chat.TranscriptParagraph
import app.hapi.companion.feature.chat.TranscriptRow
import app.hapi.companion.feature.chat.TranscriptRun
import app.hapi.companion.feature.chat.TranscriptStyle

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeTranscriptRowsTest {
    private fun row(id: String, revision: Long = 0, text: String = id) = TranscriptRow(id, revision, text)

    private fun slot(id: String, revision: Long = 0, kind: String = "user-message", contentKey: Any? = id) =
        NativeComposeSlotItem(id, revision, kind, contentKey) { }

    private val NativeTranscriptEntry.textRow: TranscriptRow
        get() = (item as NativeTranscriptItem.Text).row

    private fun NativeTranscriptSnapshot.rowOf(row: TranscriptRow): TranscriptRow =
        (items[positionOf(row.id)!!] as NativeTranscriptItem.Text).row

    @Test fun `reorder preserves IDs without hashing logical identity`() {
        val rows = NativeTranscriptRows()
        // Known String.hashCode collision; RecyclerView still needs distinct stable IDs.
        assertEquals("Aa".hashCode(), "BB".hashCode())
        rows.replace(listOf(row("Aa"), row("BB")))
        val first = rows[0].stableId
        val second = rows[1].stableId
        assertNotEquals(first, second)

        val previous = rows.replace(listOf(row("older"), row("BB"), row("Aa")))
        assertEquals(listOf("Aa", "BB"), previous.map { it.item.id })
        assertEquals(second, rows[1].stableId)
        assertEquals(first, rows[2].stableId)
        assertEquals(2, rows.positionOf("Aa"))
    }

    @Test fun `row revisions survive stale snapshots and state-only acknowledgements`() {
        val rows = NativeTranscriptRows()
        val original = row("local-send", revision = 1, text = "第一行\n\nمرحبا\n")
        rows.replace(listOf(original))
        val stableId = rows[0].stableId
        assertEquals(
            NativeTranscriptItem.Text(original),
            rows.update(NativeTranscriptItem.Text(original.copy(revision = 2))),
        )
        assertNull(rows.update(NativeTranscriptItem.Text(original)))
        assertNull(rows.update(NativeTranscriptItem.Text(original.copy(revision = 2, text = ""))))
        assertNull(rows.update(NativeTranscriptItem.Text(row("unknown", revision = 9))))

        rows.replace(listOf(row("older"), original.copy(text = "stale")))
        assertEquals(original.copy(revision = 2), rows[1].textRow)
        assertEquals(stableId, rows[1].stableId)
        assertTrue(original.samePresentation(rows[1].textRow))

        val corrected = original.copy(revision = 3, text = "updated\r\nsecond\n")
        assertEquals(
            NativeTranscriptItem.Text(original.copy(revision = 2)),
            rows.update(NativeTranscriptItem.Text(corrected)),
        )
        assertEquals(corrected, rows[1].textRow)
    }

    @Test fun `when a reading row is removed prefer a later survivor before an earlier survivor`() {
        val rows = NativeTranscriptRows()
        rows.replace(listOf("a", "b", "c", "d").map { row(it) })
        val previous = rows.replace(listOf(row("d"), row("a")))
        assertEquals(0, rows.anchorPosition("b", previous))
        assertEquals(1, rows.anchorPosition("a", previous))
        rows.replace(listOf(row("a")))
        assertEquals(0, rows.anchorPosition("b", previous))
        rows.replace(emptyList())
        assertNull(rows.anchorPosition("b", previous))
    }

    @Test fun `duplicate snapshot is rejected without modifying resident state`() {
        val rows = NativeTranscriptRows()
        rows.replace(listOf(row("a")))
        val original = rows[0]
        assertThrows(IllegalArgumentException::class.java) {
            rows.replace(listOf(row("b"), row("a", revision = 2), row("b")))
        }
        assertEquals(1, rows.size)
        assertEquals(original, rows[0])
        assertNull(rows.positionOf("b"))
    }

    @Test fun `snapshot and resident updates do not share caller-owned range lists`() {
        val run = TranscriptRun(0, 1, TranscriptStyle.Strong)
        val paragraph = TranscriptParagraph(0, 1)
        val link = TranscriptLink(0, 1, TranscriptLinkTarget.File("README.md", 1))
        val inline = mutableListOf(run)
        val paragraphs = mutableListOf(paragraph)
        val links = mutableListOf(link)
        val incoming = mutableListOf(row("a").copy(inline = inline, paragraphs = paragraphs, links = links))
        val snapshot = NativeTranscriptSnapshot.copyOf(incoming)
        inline.clear()
        paragraphs.clear()
        links.clear()
        incoming[0] = row("mutated")
        assertEquals(listOf("a"), snapshot.ids)
        assertEquals(listOf(run), snapshot.rowOf(row("a")).inline)
        assertEquals(listOf(paragraph), snapshot.rowOf(row("a")).paragraphs)
        assertEquals(listOf(link), snapshot.rowOf(row("a")).links)

        val rows = NativeTranscriptRows()
        rows.replace(snapshot)
        rows.update(
            NativeTranscriptItem.Text(
                row("a", revision = 1).copy(inline = inline, paragraphs = paragraphs, links = links),
            ),
        )
        inline += run
        paragraphs += paragraph
        links += link
        assertTrue(rows[0].textRow.inline.isEmpty())
        assertTrue(rows[0].textRow.paragraphs.isEmpty())
        assertTrue(rows[0].textRow.links.isEmpty())
        assertEquals(listOf(run), snapshot.rowOf(row("a")).inline)
    }

    @Test fun `commit merges live and staged revisions and notifies only changed survivors`() {
        val rows = NativeTranscriptRows()
        val a = row("a")
        val b = row("b")
        rows.replace(listOf(a, b))
        val aId = rows[0].stableId
        val bId = rows[1].stableId
        val c = row("c", revision = 3, text = "new pending row")
        val staged = NativeTranscriptSnapshot.copyOf(listOf(c, a.copy(revision = 2), b))
        val target = NativeTranscriptSnapshot.copyOf(
            listOf(b.copy(revision = 4, text = "new snapshot"), c.copy(revision = 1, text = "stale"), a),
            staged,
        )
        val live = a.copy(revision = 5, text = "streamed while diffing")
        rows.update(NativeTranscriptItem.Text(live))
        val commit = rows.replace(target)
        assertEquals(listOf(0), commit.changedPositions)
        assertEquals(listOf(live, b), commit.previous.map { it.textRow })
        assertEquals(bId, rows[0].stableId)
        assertEquals(c, rows[1].textRow)
        assertEquals(aId, rows[2].stableId)
        assertEquals(live, rows[2].textRow)
        assertNull(rows.update(NativeTranscriptItem.Text(c.copy(revision = 2))))
    }

    @Test fun `bucket change restarts the row under a fresh stable id`() {
        val rows = NativeTranscriptRows()
        rows.replace(listOf(row("a"), row("b")))
        val textId = rows[0].stableId
        val neighbourId = rows[1].stableId

        // A row switching render buckets is a restart, never a rebind across view types.
        val restart = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf<NativeTranscriptItem>(slot("a"), NativeTranscriptItem.Text(row("b")))),
        )
        assertTrue(restart.changedPositions.isEmpty())
        assertNotEquals(textId, rows[0].stableId)
        assertEquals(neighbourId, rows[1].stableId)
        assertTrue(rows[0].item is NativeTranscriptItem.Slot)

        // The restart also applies to slot rows becoming text rows.
        val backToText = rows.replace(NativeTranscriptSnapshot.copyOf(listOf(row("a", revision = 1), row("b"))))
        assertTrue(backToText.changedPositions.isEmpty())
        assertNotEquals(textId, rows[0].stableId)
        assertTrue(rows[0].item is NativeTranscriptItem.Text)
    }

    @Test fun `slot revisions rebind in place and notify only presentation changes`() {
        val rows = NativeTranscriptRows()
        rows.replace(NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", kind = "tool-group", contentKey = "v1"))))
        val stableId = rows[0].stableId

        // Same contentKey: a state-only acknowledgement revises without a change notification.
        val stateOnly = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 1, kind = "tool-group", contentKey = "v1"))),
        )
        assertTrue(stateOnly.changedPositions.isEmpty())
        assertEquals(stableId, rows[0].stableId)
        assertEquals(1L, rows[0].item.revision)

        // A changed block revises the same stable id in place.
        val changed = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 2, kind = "tool-group", contentKey = "v2"))),
        )
        assertEquals(listOf(0), changed.changedPositions)
        assertEquals(stableId, rows[0].stableId)

        // A different card family on the same logical id stays in the slot bucket:
        // same view type, same stable id, one presentation change.
        val refamily = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 3, kind = "cli-output", contentKey = "v3"))),
        )
        assertEquals(listOf(0), refamily.changedPositions)
        assertEquals(stableId, rows[0].stableId)
    }

    @Test fun `update rejects cross-bucket revisions in place`() {
        val rows = NativeTranscriptRows()
        rows.replace(NativeTranscriptSnapshot.copyOfItems(listOf(slot("a", revision = 1))))
        assertNull(rows.update(NativeTranscriptItem.Text(row("a", revision = 2))))
        assertEquals(1L, rows[0].item.revision)

        rows.replace(listOf(row("b", revision = 1)))
        assertNull(rows.update(slot("b", revision = 2)))
        assertEquals(1L, rows[0].item.revision)
    }

    @Test fun `mixed windows keep the logical reading anchor across restarts`() {
        val rows = NativeTranscriptRows()
        rows.replace(
            NativeTranscriptSnapshot.copyOfItems(
                listOf(
                    NativeTranscriptItem.Text(row("a")),
                    slot("b"),
                    NativeTranscriptItem.Text(row("c")),
                    slot("d"),
                ),
            ),
        )
        val previous = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(
                listOf(slot("b"), NativeTranscriptItem.Text(row("c")), slot("e")),
            ),
        ).previous
        // "a" and "d" are gone; "b" survives as a slot and anchors by logical id.
        assertEquals(0, rows.anchorPosition("b", previous))
        assertEquals(1, rows.anchorPosition("c", previous))
        assertEquals(1, rows.anchorPosition("d", previous))
        assertEquals(0, rows.anchorPosition("a", previous))
    }

    private fun NativeTranscriptRows.replace(rows: List<TranscriptRow>): List<NativeTranscriptEntry> =
        replace(NativeTranscriptSnapshot.copyOf(rows)).previous
}
