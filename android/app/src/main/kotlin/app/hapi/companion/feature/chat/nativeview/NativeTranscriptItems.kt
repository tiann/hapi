package app.hapi.companion.feature.chat.nativeview

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionContext
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Modifier
import app.hapi.companion.feature.chat.TranscriptRow

/**
 * One hybrid transcript row for [NativeTranscript], opted in per submission:
 * pure and shared rich text stays a [Text] row on [NativeTranscriptText], and
 * everything the text renderer cannot carry — complex tools, attachments, and
 * the interactions around them — is a [Slot] row composed into a reusable
 * ComposeView slot owned by a [NativeComposeSlotHost]. A transcript fed only
 * [Text] rows (the `submitRows` path) keeps the text-only behaviour byte for
 * byte: one TextView per row, no interop, no slot host required.
 *
 * The host owns projection, ordering, row identity and revisions, exactly as
 * for text rows: `id` is the logical key (stable across an optimistic send and
 * its acknowledgement, e.g. `VisibleChatBlock.transcriptKey`), `revision` is
 * monotonically increasing per id, and a strictly newer revision revises a
 * resident row in place.
 */
sealed interface NativeTranscriptItem {
    val id: String
    val revision: Long

    /** Rich-text row: [row] is rendered by [NativeTranscriptText] with its inline styles and links. */
    data class Text(val row: TranscriptRow) : NativeTranscriptItem {
        override val id: String get() = row.id
        override val revision: Long get() = row.revision
    }

    /**
     * Compose-hosted row. [content] is consumed directly by the production card
     * renderers (`ChatBlockCard`, `UserTextBlockView`, `TranscriptMessageContent`)
     * — it receives the row's root [Modifier] and owns its own width and
     * padding policy, as it does inside the lazy transcript. No feature is
     * degraded to a summary: the card is the same one the lazy host shows.
     *
     * [kind] is the card-family bucket (e.g. `VisibleChatBlock.contentKind`).
     * Keep it stable per card family — never encode transient state such as a
     * tool's running status in it; state changes are [revision] bumps. A row
     * that changes [kind] rebinds with a fresh saveable scope.
     *
     * [contentKey] is the presentation identity used to drop no-op revisions
     * (a state-only acknowledgement): pass the block the content is derived
     * from, so structural equality of that block decides whether a rebinding
     * is needed. `null` treats every newer revision as a presentation change. The key and
     * values captured by content must be immutable for the lifetime of that revision.
     */
    interface Slot : NativeTranscriptItem {
        val kind: String
        val contentKey: Any?
        val content: @Composable (Modifier) -> Unit
    }
}

/** Concrete [NativeTranscriptItem.Slot] for hosts without a slot model of their own. */
class NativeComposeSlotItem(
    override val id: String,
    override val revision: Long,
    override val kind: String,
    override val contentKey: Any? = null,
    override val content: @Composable (Modifier) -> Unit,
) : NativeTranscriptItem.Slot

/**
 * The reusable Compose slot host for a hybrid [NativeTranscript]. One per
 * chat screen: capture the surrounding composition's context (inside every
 * CompositionLocal the rows follow — theme, tokens, markdown cache, chat
 * interactions, saveable registry) and hand it here.
 *
 * The shared [androidx.compose.runtime.saveable.SaveableStateHolder] is
 * remembered in the host composition, so complex-row state (group folding,
 * translation) is keyed by row and card family and survives recycling into
 * another pooled slot; it lives as long as the host composition does.
 */
@Composable
fun rememberNativeComposeSlotHost(parent: CompositionContext): NativeComposeSlotHost {
    val saveable = rememberSaveableStateHolder()
    return remember(parent, saveable) { NativeComposeSlotHost(parent, saveable) }
}

/**
 * Structure identity for the background diff and the fast paths: a row that
 * switches its render bucket (text ↔ slot) restarts under a fresh stable id
 * instead of being rebound across view types. Two rows with the same logical
 * id never share a bucket comparison with different renderers.
 */
internal fun NativeTranscriptItem.structureKey(): String = when (this) {
    is NativeTranscriptItem.Text -> "$id|text"
    is NativeTranscriptItem.Slot -> "$id|slot"
}

/** Saveable scope of a slot row: length-prefixed logical key plus card family (kind may contain `|`). */
internal fun NativeTranscriptItem.Slot.saveKey(): String = "${id.length}:$id|$kind"

/**
 * Presentation equality for revision dedup. Text rows keep
 * [TranscriptRow.samePresentation]; slot rows compare [NativeTranscriptItem.Slot.kind]
 * and [NativeTranscriptItem.Slot.contentKey] — two revisions without a
 * [NativeTranscriptItem.Slot.contentKey] never compare equal, because a missing
 * key is an unknown presentation, not a known-unchanged one; a bucket change is
 * always a presentation change.
 */
internal fun NativeTranscriptItem.samePresentation(other: NativeTranscriptItem): Boolean = when {
    this is NativeTranscriptItem.Text && other is NativeTranscriptItem.Text -> row.samePresentation(other.row)
    this is NativeTranscriptItem.Slot && other is NativeTranscriptItem.Slot ->
        kind == other.kind && contentKey != null && contentKey == other.contentKey
    else -> false
}
