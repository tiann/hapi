package app.hapi.companion.feature.chat.nativeview

import android.content.Context
import android.os.Trace
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import androidx.annotation.MainThread
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import app.hapi.companion.feature.chat.TranscriptLinkTarget
import app.hapi.companion.feature.chat.TranscriptRow
import app.hapi.companion.feature.chat.TranscriptRowKind
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.roundToInt

private val defaultStructureDispatcher = Dispatchers.Default.limitedParallelism(1)

/**
 * Text/inline-style transcript prototype, not wired to product navigation. One instance per window/epoch:
 * `AndroidView(factory = { NativeTranscript(context, slots, onLink) }, update = { it.submitItems(items) })`.
 *
 * Opt-in hybrid rows: `submitRows` keeps the pure-text behaviour — one
 * [NativeTranscriptText] per row, no interop. `submitItems` mixes
 * [NativeTranscriptItem.Text] rows with [NativeTranscriptItem.Slot] rows, whose
 * content is composed by production cards into the reusable ComposeView slots
 * of a [NativeComposeSlotHost] (one shared view type, one recycled slot pool).
 * Submitting slot rows without a slot host is rejected.
 *
 * The host owns projection, ordering and row identity (e.g. the same local ID at send and ACK).
 * Submit ordered snapshots on the UI thread. Non-empty structural changes publish asynchronously,
 * latest structure first; [updateItem] immediately revises a resident row independently of the diff.
 * Revisions that arrive before the adapter consumes its update share one payload for that row.
 */
class NativeTranscript internal constructor(
    context: Context,
    private val structureDispatcher: CoroutineDispatcher,
    onLink: ((TranscriptLinkTarget) -> Unit)? = null,
    private val composeSlots: NativeComposeSlotHost? = null,
) : RecyclerView(context) {
    constructor(context: Context) : this(context, defaultStructureDispatcher)
    constructor(context: Context, onLink: (TranscriptLinkTarget) -> Unit) : this(context, defaultStructureDispatcher, onLink)

    /** Hybrid host: mixed windows keep the text renderer for rich text, Compose slots for the rest. */
    constructor(
        context: Context,
        composeSlots: NativeComposeSlotHost,
        onLink: ((TranscriptLinkTarget) -> Unit)? = null,
    ) : this(context, defaultStructureDispatcher, onLink, composeSlots)

    private val rows = NativeTranscriptRows()
    private val pendingRevisions = HashSet<Long>()
    private val linearLayout = TranscriptLayout(context)
    private val transcriptAdapter = TranscriptAdapter(rows, onLink, composeSlots)
    private val structureScope = CoroutineScope(Dispatchers.Main.immediate)
    private var structureJob: Job? = null
    private var structureGeneration = 0L
    private var pendingStructure: PendingStructure? = null

    private data class PendingStructure(val generation: Long, val snapshot: NativeTranscriptSnapshot)

    private sealed interface Viewport {
        data object Tail : Viewport
        data class Anchor(val id: String, val offsetPx: Int) : Viewport
    }

    private var followsTail = true
    private var touching = false
    private val canFollowTail get() = followsTail && !touching && scrollState == SCROLL_STATE_IDLE
    // Several submissions can precede the next layout. Carry the ID rather than a stale position.
    private var pendingViewport: Viewport? = null
    internal var layoutPasses = 0
        private set

    init {
        layoutManager = linearLayout
        adapter = transcriptAdapter
        // No temporary duplicate/fading body on ACK or when restoring a reading anchor.
        itemAnimator = null
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        // With exact bounds (e.g. AndroidView.fillMaxSize), adapter updates can run before the
        // window draw via RecyclerView's animation callback, without remeasuring the Compose host.
        // Wrap-content/intrinsic measurement still needs the ordinary parent layout path.
        setHasFixedSize(MeasureSpec.getMode(widthSpec) == MeasureSpec.EXACTLY &&
            MeasureSpec.getMode(heightSpec) == MeasureSpec.EXACTLY)
        super.onMeasure(widthSpec, heightSpec)
    }

    /** Text-only submissions: rows are wrapped as [NativeTranscriptItem.Text] internally. */
    @MainThread
    fun submitRows(snapshot: List<TranscriptRow>) {
        submitItems(snapshot.map(NativeTranscriptItem::Text))
    }

    @MainThread
    fun submitItems(items: List<NativeTranscriptItem>) {
        if (composeSlots == null && items.any { it is NativeTranscriptItem.Slot }) {
            throw IllegalArgumentException(
                "NativeTranscript renders slot rows only with a NativeComposeSlotHost (see rememberNativeComposeSlotHost)",
            )
        }
        val pending = pendingStructure
        val target = NativeTranscriptSnapshot.copyOfItems(items, pending?.snapshot).rebaseBuckets(rows)
        submitSnapshot(target)
    }

    private fun submitSnapshot(target: NativeTranscriptSnapshot) {
        val pending = pendingStructure
        when {
            target.structureKeys == rows.structureKeys || rows.size == 0 || target.ids.isEmpty() -> {
                // Same order (including render buckets), initial population, or clear: content/range notifications.
                cancelStructure()
                commit(target, diff = null)
            }
            pending != null && target.structureKeys == pending.snapshot.structureKeys -> {
                // A stream can publish new content faster than DiffUtil can run. Do not restart
                // a structurally identical request: its result is valid for the newest content.
                pendingStructure = pending.copy(snapshot = target)
            }
            else -> {
                cancelStructure()
                pendingStructure = PendingStructure(structureGeneration, target)
                scheduleStructure()
            }
        }
    }

    private fun scheduleStructure() {
        val pending = pendingStructure ?: return
        if (!isAttachedToWindow || structureJob != null) return
        val oldKeys = rows.structureKeys
        val newKeys = pending.snapshot.structureKeys
        val generation = pending.generation
        val job = structureScope.launch(start = CoroutineStart.LAZY) {
            val diff = withContext(structureDispatcher) {
                DiffUtil.calculateDiff(object : DiffUtil.Callback() {
                    override fun getOldListSize(): Int = oldKeys.size
                    override fun getNewListSize(): Int = newKeys.size
                    override fun areItemsTheSame(oldItemPosition: Int, newItemPosition: Int): Boolean {
                        ensureActive()
                        return oldKeys[oldItemPosition] == newKeys[newItemPosition]
                    }
                    override fun areContentsTheSame(oldItemPosition: Int, newItemPosition: Int): Boolean {
                        ensureActive()
                        return true // Contents are reconciled against the live resident rows on commit.
                    }
                })
            }
            val latest = pendingStructure ?: return@launch
            if (latest.generation != generation || !isAttachedToWindow) return@launch
            pendingStructure = null
            structureJob = null
            val current = latest.snapshot.rebaseBuckets(rows)
            if (current === latest.snapshot) {
                commit(current, diff)
            } else {
                // Do not dispatch a diff for the wrong view types. Recompute only when a
                // newer resident revision invalidated a pending renderer switch.
                submitSnapshot(current)
            }
        }
        structureJob = job
        job.start()
    }

    private fun cancelStructure() {
        structureGeneration++
        structureJob?.cancel()
        structureJob = null
        pendingStructure = null
    }

    private fun commit(snapshot: NativeTranscriptSnapshot, diff: DiffUtil.DiffResult?) {
        val previousSize = rows.size
        val structural = diff != null || previousSize != snapshot.ids.size
        // The reader may have moved while the calculation ran. Use the attached holders now.
        val viewport = viewportToPreserve()
        val replacement = rows.replace(snapshot)
        // Rows removed from the window release their slot saveable state here.
        composeSlots?.retain(snapshot.slotKeys)
        if (!structural && replacement.changedPositions.isEmpty()) return
        // Visible slot-only changes can reach Compose before RecyclerView starts a layout.
        // Preserve an explicit viewport only if the adapter actually has work to dispatch.
        if (structural) rememberViewport(viewport, replacement.previous)
        when {
            diff != null -> diff.dispatchUpdatesTo(transcriptAdapter)
            previousSize == 0 && rows.size > 0 -> transcriptAdapter.notifyItemRangeInserted(0, rows.size)
            previousSize > 0 && rows.size == 0 -> transcriptAdapter.notifyItemRangeRemoved(0, previousSize)
        }
        for (position in replacement.changedPositions) {
            val entry = rows[position]
            if (!structural && updateVisibleSlot(position, entry)) continue
            if (!structural && pendingViewport == null) rememberViewport(viewport, replacement.previous)
            val stableId = entry.stableId
            if (pendingRevisions.add(stableId)) {
                // Structural notifications have remapped any outstanding revision payloads.
                transcriptAdapter.notifyItemChanged(position, RevisionPayload(stableId))
            }
        }
    }

    /** Apply a newer revision to a resident text row or to the newest staged structure. */
    @MainThread
    fun updateRow(row: TranscriptRow): Boolean = updateItem(NativeTranscriptItem.Text(row))

    /**
     * Apply a newer revision to a resident row or to the newest staged structure. A slot row is
     * revised with a same-bucket slot item; a bucket switch is structural and travels with a
     * submission, so [updateRow] never converts a slot row into a text row or the other way round.
     */
    @MainThread
    fun updateItem(item: NativeTranscriptItem): Boolean {
        val position = rows.positionOf(item.id)
        if (position == null) {
            val pending = pendingStructure ?: return false
            val updated = pending.snapshot.withRevision(item) ?: return false
            pendingStructure = pending.copy(snapshot = updated)
            return true
        }
        val previous = rows.update(item) ?: return false
        val entry = rows[position]
        val stableId = entry.stableId
        if (previous.samePresentation(entry.item) || updateVisibleSlot(position, entry)) return true
        if (pendingRevisions.add(stableId)) {
            val child = findViewHolderForItemId(stableId)?.itemView
            if (pendingViewport == null && child != null && isInViewport(child)) {
                rememberViewport(viewportToPreserve())
            }
            // The adapter binds the latest entry; older revisions in this batch need no second
            // payload. Don't defer the first notification to another animation callback.
            transcriptAdapter.notifyItemChanged(position, RevisionPayload(stableId))
        }
        return true
    }

    /**
     * A normal payload rebind happens during RecyclerView's pre-draw layout. Publishing Compose
     * state there is one frame too late for its recomposer. For a still visible slot with the same
     * key and family, submit the state immediately. Compose owns subsequent draw/measure invalidation.
     * Detached holders and structural/type changes still use normal adapter notifications.
     */
    private fun updateVisibleSlot(position: Int, entry: NativeTranscriptEntry): Boolean {
        val item = entry.item as? NativeTranscriptItem.Slot ?: return false
        if (isComputingLayout || hasPendingAdapterUpdates() || entry.stableId in pendingRevisions) return false
        val holder = findViewHolderForItemId(entry.stableId) as? TranscriptAdapter.SlotHolder ?: return false
        if (holder.bindingAdapterPosition != position || holder.itemView.parent !== this ||
            !holder.itemView.isAttachedToWindow || !isInViewport(holder.itemView)) return false
        return holder.updateVisible(item)
    }

    /** Restore an explicit reading location. A negative offset shows a partially scrolled top row. */
    @MainThread
    fun scrollToRow(id: String, offsetPx: Int = 0): Boolean {
        if (rows.positionOf(id) == null) return false
        stopScroll()
        followsTail = false
        pendingViewport = Viewport.Anchor(id, offsetPx)
        requestLayout()
        return true
    }

    /** Explicitly resume tail following, including when the final row is taller than the viewport. */
    @MainThread
    fun scrollToTail() {
        stopScroll()
        followsTail = true
        if (rows.size > 0) {
            pendingViewport = Viewport.Tail
            requestLayout()
        }
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            touching = true
            preserveTouchLocation()
        }
        val handled = super.dispatchTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL ||
            (event.actionMasked == MotionEvent.ACTION_DOWN && !handled)
        ) {
            touching = false
        }
        return handled
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        scheduleStructure()
    }

    override fun onDetachedFromWindow() {
        cancelStructure()
        pendingViewport = null
        pendingRevisions.clear()
        touching = false
        // Cached and pooled slots are not released by the window detach; dispose their
        // compositions here (attached children were already released by RecyclerView).
        composeSlots?.onTranscriptDetached()
        super.onDetachedFromWindow()
    }

    override fun onScrolled(dx: Int, dy: Int) {
        super.onScrolled(dx, dy)
        if (dy < 0) followsTail = false
        if (dy != 0 && !canFollowTail) preserveTouchLocation()
    }

    private fun preserveTouchLocation() {
        if (pendingViewport != null) {
            pendingViewport = attachedAnchor()?.takeIf { rows.positionOf(it.id) != null }
                ?: pendingViewport as? Viewport.Anchor
        }
    }

    private fun viewportToPreserve(): Viewport? = when {
        canFollowTail -> Viewport.Tail
        else -> pendingViewport as? Viewport.Anchor ?: attachedAnchor()
    }

    private fun isInViewport(child: View): Boolean =
        linearLayout.getDecoratedBottom(child) > paddingTop &&
            linearLayout.getDecoratedTop(child) < height - paddingBottom

    private fun attachedAnchor(): Viewport.Anchor? {
        val first = linearLayout.findFirstVisibleItemPosition()
        val top = linearLayout.findViewByPosition(first) ?: return null
        // During a run of diffs, attached holders may still be displaying a previous snapshot.
        val id = (getChildViewHolder(top) as? RowHolder)?.boundId ?: return null
        return Viewport.Anchor(id, linearLayout.getDecoratedTop(top) - paddingTop)
    }

    private fun rememberViewport(viewport: Viewport?, previous: List<NativeTranscriptEntry> = emptyList()) {
        if (rows.size == 0) {
            pendingViewport = null
            followsTail = true
            return
        }
        pendingViewport = when (viewport) {
            is Viewport.Anchor -> rows.anchorPosition(viewport.id, previous)?.let { position ->
                Viewport.Anchor(rows[position].item.id, viewport.offsetPx)
            }
            Viewport.Tail -> viewport
            null -> pendingViewport
        }
    }

    private inner class TranscriptLayout(context: Context) : LinearLayoutManager(context) {
        private var installingAnchor = false

        init {
            stackFromEnd = true
        }

        override fun requestLayout() {
            // scrollToPosition* normally schedules a layout; this anchor is for the current pass.
            if (!installingAnchor) super.requestLayout()
        }

        override fun onLayoutChildren(recycler: Recycler, state: State) {
            if (state.isPreLayout) {
                super.onLayoutChildren(recycler, state)
                return
            }
            val viewport = when {
                pendingViewport == Viewport.Tail && !canFollowTail -> attachedAnchor()
                pendingViewport != null -> pendingViewport
                // An expanding tool or decoded image can request a child layout without an
                // adapter payload. stackFromEnd would anchor its bottom, hiding its header.
                rows.hasSlots && !canFollowTail && !touching && scrollState == SCROLL_STATE_IDLE -> attachedAnchor()
                else -> null
            }
            val tailPosition = state.itemCount - 1
            layoutPasses++
            Trace.beginSection("HapiNativeTranscript:layout")
            try {
                installingAnchor = true
                try {
                    when (viewport) {
                        Viewport.Tail -> if (tailPosition >= 0) scrollToPosition(tailPosition)
                        is Viewport.Anchor -> rows.positionOf(viewport.id)?.let { position ->
                            scrollToPositionWithOffset(position, viewport.offsetPx)
                        }
                        null -> Unit
                    }
                } finally {
                    installingAnchor = false
                }
                super.onLayoutChildren(recycler, state)
                if (viewport == Viewport.Tail) {
                    // If a newly measured tail outgrows the space in which it was anchored (e.g.
                    // jumping back to a partially visible row), correct against its actual height
                    // inside this pass. RecyclerView.scrollBy after layout would request a draw.
                    val tail = findViewByPosition(tailPosition) ?: return
                    val overflow = getDecoratedBottom(tail) - (height - paddingBottom)
                    if (overflow > 0) scrollVerticallyBy(overflow, recycler, state)
                }
            } finally {
                Trace.endSection()
            }
        }

        override fun onItemsUpdated(recyclerView: RecyclerView, positionStart: Int, itemCount: Int, payload: Any?) {
            // Offscreen updates can be consumed without a layout pass.
            if (payload is RevisionPayload) pendingRevisions.remove(payload.stableId)
        }

        override fun onLayoutCompleted(state: State) {
            super.onLayoutCompleted(state)
            pendingViewport = null
            // A structural diff can remove a row before the pending payload is dispatched.
            pendingRevisions.clear()
        }
    }

    private class RevisionPayload(val stableId: Long)

    /** Row holders: text rows keep the TextView; slot rows hold a pooled Compose slot. */
    private abstract class RowHolder(view: View) : ViewHolder(view) {
        abstract val boundId: String?
        abstract fun bind(entry: NativeTranscriptEntry)
        abstract fun clear()
    }

    private class TranscriptAdapter(
        private val rows: NativeTranscriptRows,
        private val onLink: ((TranscriptLinkTarget) -> Unit)?,
        private val slots: NativeComposeSlotHost?,
    ) : Adapter<RowHolder>() {
        init {
            setHasStableIds(true)
        }

        override fun getItemCount(): Int = rows.size
        override fun getItemId(position: Int): Long = rows[position].stableId

        override fun getItemViewType(position: Int): Int = when (rows[position].item) {
            is NativeTranscriptItem.Text -> VIEW_TYPE_TEXT
            is NativeTranscriptItem.Slot -> VIEW_TYPE_SLOT
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RowHolder {
            if (viewType == VIEW_TYPE_SLOT) {
                val host = slots ?: error("NativeTranscript renders slot rows only with a NativeComposeSlotHost")
                return SlotHolder(host.createSlot(parent.context))
            }
            val context = parent.context
            val body = NativeTranscriptText(context).apply {
                layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT)
                val density = resources.displayMetrics.density
                val horizontal = (16 * density).roundToInt()
                val vertical = (8 * density).roundToInt()
                setPaddingRelative(horizontal, vertical, horizontal, vertical)
                textSize = 16f
            }
            return TextHolder(body, onLink)
        }

        override fun onBindViewHolder(holder: RowHolder, position: Int) {
            holder.bind(rows[position])
        }

        override fun onBindViewHolder(holder: RowHolder, position: Int, payloads: MutableList<Any>) {
            // A merged or dropped payload is fine: both paths reconcile from the latest row and
            // never replace unchanged text on the same logical holder (e.g. a kind-only update).
            holder.bind(rows[position])
        }

        override fun onViewRecycled(holder: RowHolder) {
            holder.clear()
        }

        override fun onFailedToRecycleView(holder: RowHolder): Boolean {
            holder.clear()
            return true
        }

        class SlotHolder(private val slot: NativeComposeSlot) : RowHolder(slot.container) {
            fun updateVisible(item: NativeTranscriptItem.Slot): Boolean = slot.updateVisible(item)
            override val boundId: String? get() = slot.bound.value?.id
            override fun bind(entry: NativeTranscriptEntry) {
                val item = entry.item as? NativeTranscriptItem.Slot ?: return
                slot.bind(item)
            }

            override fun clear() = slot.releaseBinding()
        }
    }

    private class TextHolder(
        private val body: TextView,
        private val onLink: ((TranscriptLinkTarget) -> Unit)?,
    ) : RowHolder(body) {
        private var boundStableId = RecyclerView.NO_ID
        private var boundRow: TranscriptRow? = null
        override val boundId: String? get() = boundRow?.id

        override fun bind(entry: NativeTranscriptEntry) {
            val row = (entry.item as? NativeTranscriptItem.Text)?.row ?: return
            val previous = boundRow
            if (boundStableId != entry.stableId || previous == null || previous.text != row.text ||
                previous.inline != row.inline || previous.links != row.links
            ) {
                body.text = row.toNativeTranscriptText(onLink)
            }
            if (previous?.kind != row.kind) {
                body.gravity = Gravity.TOP or (if (row.kind == TranscriptRowKind.User) Gravity.END else Gravity.START)
            }
            boundStableId = entry.stableId
            boundRow = row
        }

        override fun clear() {
            boundStableId = RecyclerView.NO_ID
            boundRow = null
            body.text = ""
        }
    }

    private companion object {
        const val VIEW_TYPE_TEXT = 0
        const val VIEW_TYPE_SLOT = 1
    }
}
