package app.hapi.companion.feature.chat.nativeview

import app.hapi.companion.feature.chat.TranscriptRow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier

/** The hybrid row model: buckets, saveable keys, and revision dedup rules. */
class NativeTranscriptItemsTest {
    private fun text(id: String, revision: Long = 0) =
        NativeTranscriptItem.Text(TranscriptRow(id, revision, id))

    private fun slot(
        id: String,
        revision: Long = 0,
        kind: String = "user-message",
        contentKey: Any? = null,
    ) = NativeComposeSlotItem(id, revision, kind, contentKey) { }

    @Test fun `text items delegate identity and revision to the row`() {
        val item = text("a", revision = 3)
        assertEquals("a", item.id)
        assertEquals(3L, item.revision)
        assertEquals(item.row.id, item.id)
        assertEquals(NativeTranscriptItem.Text(TranscriptRow("a", 3, "a")), item)
    }

    @Test fun `structure keys separate render buckets and stay collision-free`() {
        assertEquals("a|text", text("a").structureKey())
        assertEquals("a|slot", slot("a").structureKey())
        assertNotEquals(text("a").structureKey(), slot("a").structureKey())
        // Ids containing the separator stay distinct.
        assertNotEquals(text("a|text").structureKey(), text("a").structureKey())
        assertEquals(text("a|text").structureKey(), "a|text|text")
    }

    @Test fun `save keys are length-prefixed so kinds may contain the separator`() {
        // "a" + "b|c" and "a|b" + "c" are different rows, not one key.
        val first = slot("a", kind = "b|c").saveKey()
        val second = slot("a|b", kind = "c").saveKey()
        assertNotEquals(first, second)
        // Round-trip: the key recovers the id exactly, then the kind.
        val roundTrip = slot("a|b", kind = "c").saveKey()
        val separator = roundTrip.indexOf(':')
        val idLength = roundTrip.substring(0, separator).toInt()
        assertEquals("a|b", roundTrip.substring(separator + 1, separator + 1 + idLength))
        assertEquals("|c", roundTrip.substring(separator + 1 + idLength))
        // Same id, different family: different scope.
        assertNotEquals(slot("a", kind = "tool-group").saveKey(), slot("a", kind = "cli-output").saveKey())
    }

    @Test fun `slot presentation requires a known contentKey`() {
        // A missing key is an unknown presentation, never a known-unchanged one:
        // two revisions that both omit it must rebind.
        assertFalse(slot("a", revision = 1).samePresentation(slot("a", revision = 2)))
        assertTrue(slot("a", contentKey = "v1").samePresentation(slot("a", contentKey = "v1")))
        assertFalse(slot("a", contentKey = "v1").samePresentation(slot("a", contentKey = "v2")))
        assertFalse(slot("a", kind = "tool-group", contentKey = "v1").samePresentation(slot("a", kind = "cli-output", contentKey = "v1")))
        // Text and slot never compare equal, whatever their keys.
        assertFalse(text("a").samePresentation(slot("a")))
        assertFalse(slot("a").samePresentation(text("a")))
        assertTrue(text("a").samePresentation(text("a")))
    }

    @Test fun `revision bumps without a contentKey notify through replace`() {
        val rows = NativeTranscriptRows()
        rows.replace(NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 0, kind = "tool-group"))))
        val first = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 1, kind = "tool-group"))),
        )
        assertEquals(listOf(0), first.changedPositions)
        // Once a key is known, the same key on a newer revision is a state-only update.
        rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 2, kind = "tool-group", contentKey = "v1"))),
        )
        val stateOnly = rows.replace(
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("group", revision = 3, kind = "tool-group", contentKey = "v1"))),
        )
        assertTrue(stateOnly.changedPositions.isEmpty())
    }

    @Test fun `withRevision merges only same-bucket staged content`() {
        val staged = NativeTranscriptSnapshot.copyOfItems(
            listOf(text("a", revision = 5), slot("b", revision = 6, kind = "tool-group", contentKey = "k")),
        )
        // Same bucket, newer revision: merges.
        assertEquals(
            listOf(text("a", revision = 7)).single().row,
            (staged.withRevision(text("a", revision = 7))!!.items.single { it.id == "a" } as NativeTranscriptItem.Text).row,
        )
        // Cross bucket: not a revision; travels with the next submission.
        assertNull(staged.withRevision(slot("a", revision = 8)))
        assertNull(staged.withRevision(text("b", revision = 8)))
        // Older or equal revisions are ignored.
        assertNull(staged.withRevision(text("a", revision = 4)))
        assertNull(staged.withRevision(text("a", revision = 5)))
        assertNull(staged.withRevision(text("unknown", revision = 9)))
    }

    @Test fun `copyOfItems keeps the freshest pending content across buckets`() {
        val pending = NativeTranscriptSnapshot.copyOfItems(
            listOf(slot("a", revision = 4, kind = "tool-group", contentKey = "newer")),
        )
        val merged = NativeTranscriptSnapshot.copyOfItems(listOf(slot("a", revision = 1, kind = "tool-group")), pending)
        assertEquals(4L, (merged.items.single() as NativeTranscriptItem.Slot).revision)

        val bucketSwitch = NativeTranscriptSnapshot.copyOfItems(listOf(text("a", revision = 9)), pending)
        // The pending slot content does not leak into a text row for the same id.
        assertEquals("a", (bucketSwitch.items.single() as NativeTranscriptItem.Text).row.text)
        assertEquals(9L, bucketSwitch.items.single().revision)
    }

    @Test fun `stale switch preserves the newer staged renderer even for a new row`() {
        val staged = slot("new", revision = 5)
        val pending = NativeTranscriptSnapshot.copyOfItems(listOf(staged))
        for (revision in listOf(4L, 5L)) {
            val late = NativeTranscriptSnapshot.copyOfItems(listOf(text("new", revision)), pending)
            assertSame(staged, late.items.single())
        }
    }

    @Test fun `resident update rebases a ready diff to the correct render buckets`() {
        val rows = NativeTranscriptRows()
        rows.replace(NativeTranscriptSnapshot.copyOfItems(listOf(text("old", 1))))
        val stableId = rows[0].stableId
        val target = NativeTranscriptSnapshot.copyOfItems(listOf(text("prepend"), slot("old", 2)))
        assertSame(target, target.rebaseBuckets(rows))
        rows.update(text("old", 3))
        val rebased = target.rebaseBuckets(rows)
        assertEquals(listOf("prepend|text", "old|text"), rebased.structureKeys)
        rows.replace(rebased)
        assertEquals(stableId, rows[1].stableId)
        assertEquals(3L, rows[1].item.revision)
        val current = NativeTranscriptSnapshot.copyOfItems(listOf(text("prepend"), slot("old", 4))).rebaseBuckets(rows)
        rows.replace(current)
        assertNotEquals(stableId, rows[1].stableId)
        assertEquals(4L, rows[1].item.revision)
    }

    @Test fun `snapshot captures a custom mutable slot before handing work off`() {
        val original: @Composable (Modifier) -> Unit = {}
        val caller = object : NativeTranscriptItem.Slot {
            override var id = "before"
            override var revision = 1L
            override var kind = "group"
            override var contentKey: Any? = "presentation"
            override var content = original
        }
        val snapshot = NativeTranscriptSnapshot.copyOfItems(listOf(caller))
        caller.id = "after"
        caller.revision = 9
        caller.kind = "other"
        caller.contentKey = null
        caller.content = {}
        val frozen = snapshot.items.single() as NativeTranscriptItem.Slot
        assertEquals("before", frozen.id)
        assertEquals(1L, frozen.revision)
        assertEquals("group", frozen.kind)
        assertEquals("presentation", frozen.contentKey)
        assertSame(original, frozen.content)
    }

    @Test fun `mixed duplicate ids are rejected like text duplicates`() {
        assertThrows(IllegalArgumentException::class.java) {
            NativeTranscriptSnapshot.copyOfItems(listOf(text("a"), slot("a")))
        }
        assertThrows(IllegalArgumentException::class.java) {
            NativeTranscriptSnapshot.copyOfItems(listOf(slot("a"), slot("a")))
        }
    }

    @Test fun `snapshot exposes slot keys for retention pruning`() {
        val snapshot = NativeTranscriptSnapshot.copyOfItems(
            listOf(text("a"), slot("b", kind = "tool-group"), slot("c", kind = "cli-output")),
        )
        assertEquals(setOf(slot("b", kind = "tool-group").saveKey(), slot("c", kind = "cli-output").saveKey()), snapshot.slotKeys)
        assertTrue(NativeTranscriptSnapshot.copyOfItems(listOf(text("a"))).slotKeys.isEmpty())
    }
}
