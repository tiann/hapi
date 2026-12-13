package app.hapi.companion.feature.chat.nativeview

import app.hapi.companion.feature.chat.TranscriptRow
import java.util.Collections

internal data class NativeTranscriptEntry(val stableId: Long, val item: NativeTranscriptItem)

/** Input ownership stops here: neither callers nor a later submission can mutate this snapshot. */
internal class NativeTranscriptSnapshot private constructor(
    val items: List<NativeTranscriptItem>,
    val ids: List<String>,
    internal val positions: Map<String, Int>,
) {
    /** Diff and fast-path identity: render buckets included, so a bucket change is structural. */
    internal val structureKeys: List<String> = items.map { it.structureKey() }

    /** Saveable keys of the slot rows in this snapshot, for retention pruning. */
    internal val slotKeys: Set<String> by lazy {
        items.mapNotNullTo(HashSet()) { (it as? NativeTranscriptItem.Slot)?.saveKey() }
    }

    fun positionOf(id: String): Int? = positions[id]

    /**
     * A newer body for a row not resident yet does not invalidate the in-flight
     * structure diff — but a bucket change does, so only same-bucket revisions
     * merge; a switched renderer travels with the next submission instead.
     */
    fun withRevision(item: NativeTranscriptItem): NativeTranscriptSnapshot? {
        val position = positionOf(item.id) ?: return null
        val staged = items[position]
        if (item.revision <= staged.revision) return null
        if (item.structureKey() != staged.structureKey()) return null
        val updated = ArrayList(items)
        updated[position] = item.frozen()
        return NativeTranscriptSnapshot(Collections.unmodifiableList(updated), ids, positions)
    }

    /** Resolve a stale renderer switch before dispatching notifications for its view type. */
    fun rebaseBuckets(resident: NativeTranscriptRows): NativeTranscriptSnapshot {
        if (!resident.hasSlots && slotKeys.isEmpty()) return this
        var revised: ArrayList<NativeTranscriptItem>? = null
        for ((index, item) in items.withIndex()) {
            val current = resident.positionOf(item.id)?.let { resident[it].item } ?: continue
            if (current.revision >= item.revision && current.structureKey() != structureKeys[index]) {
                val next = revised ?: ArrayList(items).also { revised = it }
                next[index] = current
            }
        }
        return revised?.let { NativeTranscriptSnapshot(Collections.unmodifiableList(it), ids, positions) } ?: this
    }

    companion object {
        /** Text-only submissions keep the text-only snapshot semantics. */
        fun copyOf(rows: List<TranscriptRow>, pending: NativeTranscriptSnapshot? = null): NativeTranscriptSnapshot =
            copyOfItems(rows.map(NativeTranscriptItem::Text), pending)

        fun copyOfItems(
            items: List<NativeTranscriptItem>,
            pending: NativeTranscriptSnapshot? = null,
        ): NativeTranscriptSnapshot {
            val frozenItems = ArrayList<NativeTranscriptItem>(items.size)
            val ids = ArrayList<String>(items.size)
            val positions = HashMap<String, Int>(items.size)
            for ((index, item) in items.withIndex()) {
                require(positions.put(item.id, index) == null) { "Transcript row IDs must be unique" }
                ids += item.id
                val staged = pending?.positionOf(item.id)?.let { pending.items[it] }
                // A newer snapshot may carry older content, including for rows not
                // yet resident. A renderer switch also requires a newer revision.
                frozenItems += if (staged != null && staged.revision >= item.revision) {
                    staged
                } else {
                    item.frozen()
                }
            }
            return NativeTranscriptSnapshot(
                Collections.unmodifiableList(frozenItems),
                Collections.unmodifiableList(ids),
                Collections.unmodifiableMap(positions),
            )
        }
    }
}

private fun NativeTranscriptItem.frozen(): NativeTranscriptItem = when (this) {
    is NativeTranscriptItem.Text -> {
        val frozenRow = row.frozen()
        if (frozenRow === row) this else copy(row = frozenRow)
    }
    is NativeComposeSlotItem -> this
    is NativeTranscriptItem.Slot -> NativeComposeSlotItem(id, revision, kind, contentKey, content)
}

private fun TranscriptRow.frozen(): TranscriptRow {
    val frozenInline = inline.frozen()
    val frozenParagraphs = paragraphs.frozen()
    val frozenLinks = links.frozen()
    return if (frozenInline === inline && frozenParagraphs === paragraphs && frozenLinks === links) this
    else copy(inline = frozenInline, paragraphs = frozenParagraphs, links = frozenLinks)
}

private fun <T> List<T>.frozen(): List<T> =
    if (isEmpty()) emptyList() else Collections.unmodifiableList(ArrayList(this))

/** Only resident rows are retained; adapter IDs are collision-free for this View's lifetime. */
internal class NativeTranscriptRows {
    private var entries = mutableListOf<NativeTranscriptEntry>()
    private var snapshotIds = emptyList<String>()
    private var snapshotKeys = emptyList<String>()
    private var positions = emptyMap<String, Int>()
    private var nextStableId = 0L
    var hasSlots: Boolean = false
        private set

    internal class Replacement(
        val previous: List<NativeTranscriptEntry>,
        val changedPositions: List<Int>,
    )

    val size: Int get() = entries.size
    val ids: List<String> get() = snapshotIds
    val structureKeys: List<String> get() = snapshotKeys

    operator fun get(index: Int): NativeTranscriptEntry = entries[index]

    fun positionOf(id: String): Int? = positions[id]

    /**
     * Merges against the rows resident at commit, not the content seen when
     * diffing started. A row that switched render buckets restarts under a
     * fresh stable id (change-kind protection) instead of being rebound across
     * view types; the logical id still anchors the reading position.
     */
    fun replace(snapshot: NativeTranscriptSnapshot): Replacement {
        val previous = entries
        val newEntries = ArrayList<NativeTranscriptEntry>(snapshot.items.size)
        val changedPositions = ArrayList<Int>()
        for ((index, item) in snapshot.items.withIndex()) {
            val existing = positionOf(item.id)?.let(previous::get)
            newEntries += when {
                existing == null || existing.item.structureKey() != item.structureKey() ->
                    NativeTranscriptEntry(nextStableId++, item)
                item.revision > existing.item.revision -> {
                    if (!existing.item.samePresentation(item)) changedPositions += index
                    existing.copy(item = item)
                }
                else -> existing
            }
        }
        entries = newEntries
        snapshotIds = snapshot.ids
        snapshotKeys = snapshot.structureKeys
        hasSlots = snapshot.slotKeys.isNotEmpty()
        positions = snapshot.positions
        return Replacement(previous, changedPositions)
    }

    /**
     * Returns the previous bound item when a strictly newer same-bucket revision
     * is accepted; a bucket switch is not a revision — it needs a submission.
     */
    fun update(item: NativeTranscriptItem): NativeTranscriptItem? {
        val index = positionOf(item.id) ?: return null
        val entry = entries[index]
        if (item.revision <= entry.item.revision) return null
        if (item.structureKey() != entry.item.structureKey()) return null
        entries[index] = entry.copy(item = item.frozen())
        return entry.item
    }
}

/** Prefer the next surviving old row, then an earlier one, when the anchor was deleted. */
internal fun NativeTranscriptRows.anchorPosition(
    id: String,
    previous: List<NativeTranscriptEntry>,
): Int? {
    positionOf(id)?.let { return it }
    if (size == 0) return null
    val index = previous.indexOfFirst { it.item.id == id }.coerceAtLeast(0)
    for (i in index + 1 until previous.size) {
        positionOf(previous[i].item.id)?.let { return it }
    }
    for (i in index - 1 downTo 0) {
        positionOf(previous[i].item.id)?.let { return it }
    }
    return index.coerceAtMost(size - 1)
}
