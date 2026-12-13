package app.hapi.companion.feature.chat.nativeview

import android.content.Context
import android.os.Trace
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionContext
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.SaveableStateHolder
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.recyclerview.widget.RecyclerView
import java.util.Collections
import java.util.WeakHashMap

/**
 * The reusable Compose slots behind [NativeTranscript]'s hybrid rows. Not one
 * ComposeView per row: every slot row shares a single RecyclerView view type,
 * so all complex rows draw from one recycled slot pool, and binding swaps the
 * row's content into the slot's own composition instead of re-creating it.
 *
 * Construction goes through [rememberNativeComposeSlotHost]: the injected
 * [CompositionContext] makes each slot's composition a child of the host
 * composition, so theme, tokens, markdown cache, chat interactions and the
 * saveable registry flow from the chat screen without re-providing locals.
 * Composition disposal is the ComposeView's own pooling-aware strategy:
 * [ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool]
 * keeps the composition through scrap, cache and pool round-trips and disposes
 * it when the slot view is released by RecyclerView's pooling (pool overflow,
 * pool clear, or the transcript leaving the window — RecyclerView 1.4 is a
 * pooling container and releases its children on window detach). Slots are
 * tracked weakly here: a discarded slot view goes with its holder.
 */
class NativeComposeSlotHost internal constructor(
    internal val compositionContext: CompositionContext,
    internal val saveable: SaveableStateHolder,
) {
    // Weakly tracked: a discarded slot view is referenced only by RecyclerView,
    // so it leaves this set with its holder instead of leaking through the host.
    private val slots = Collections.newSetFromMap(WeakHashMap<NativeComposeSlot, Boolean>())
    private val providedKeys = HashSet<String>()
    private val boundKeys = HashSet<String>()
    private var committedKeys: Set<String> = emptySet()

    internal fun createSlot(context: Context): NativeComposeSlot {
        val slot = NativeComposeSlot(context, this)
        slots += slot
        return slot
    }

    internal fun onSlotBound(slot: NativeComposeSlot, item: NativeTranscriptItem.Slot) {
        slots += slot
        val key = item.saveKey()
        providedKeys += key
        boundKeys += key
    }

    internal fun onSlotReleased(item: NativeTranscriptItem.Slot) {
        val key = item.saveKey()
        boundKeys -= key
        // The row left the window while this slot was still showing it: its
        // saveable state is released now, not held until the next commit.
        if (key !in committedKeys && providedKeys.remove(key)) {
            saveable.removeState(key)
        }
    }

    /**
     * Row removal: saveable state for keys no longer in the committed window is
     * released here, except a key still mounted by some tracked slot (its holder
     * is recycled after this, and [onSlotReleased] then releases it). Called on
     * the main thread from the transcript's commit, alongside the diff.
     */
    internal fun retain(windowKeys: Set<String>) {
        committedKeys = windowKeys
        val iterator = providedKeys.iterator()
        while (iterator.hasNext()) {
            val key = iterator.next()
            if (key !in windowKeys && key !in boundKeys) {
                saveable.removeState(key)
                iterator.remove()
            }
        }
    }

    /**
     * The transcript left the window. Attached children were already released
     * by RecyclerView (and their compositions disposed by the strategy); the
     * cached and pooled slots still tracked here are disposed now — releasing
     * their recomposer work while the screen is away.
     */
    internal fun onTranscriptDetached() {
        for (slot in slots.toList()) slot.releaseComposition()
    }
}

/**
 * One pooled slot: a [FrameLayout] item view carrying a [ComposeView]. The
 * composition is created once per slot and reads [bound]; binding writes the
 * current row, so rebinds are recompositions, never composition teardowns.
 */
internal class NativeComposeSlot(
    context: Context,
    internal val host: NativeComposeSlotHost,
) {
    internal val container = FrameLayout(context)
    private val composeView: ComposeView
    internal val bound = mutableStateOf<NativeTranscriptItem.Slot?>(null)

    init {
        composeView = ComposeView(context).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
            // A child of the host composition: locals resolve from the chat screen.
            setParentCompositionContext(host.compositionContext)
            setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool)
            setContent { SlotBody(this@NativeComposeSlot) }
        }
        container.apply {
            layoutParams = RecyclerView.LayoutParams(
                RecyclerView.LayoutParams.MATCH_PARENT,
                RecyclerView.LayoutParams.WRAP_CONTENT,
            )
            addView(composeView)
        }
    }

    /**
     * Bind a row. Same logical key and card family: the content is swapped in
     * place and the composition is never rebuilt. A different key: the previous
     * composition is disposed synchronously first, which unmounts its saveable
     * provider (saving its state into the shared holder) before the new one
     * mounts — one key is never registered by two slot compositions at once.
     * Complex rows are the minority; correctness is worth the teardown.
     */
    fun bind(item: NativeTranscriptItem.Slot) {
        val previous = bound.value
        if (previous != null && previous.id == item.id && previous.kind == item.kind) {
            bound.value = item
        } else {
            if (composeView.hasComposition) composeView.disposeComposition()
            bound.value = item
            host.onSlotBound(this, item)
        }
        // A recycled slot arrives compositionless; a window re-attach recreates
        // through the attach listener, a visible rebind must do it explicitly.
        if (!composeView.hasComposition && composeView.isAttachedToWindow) {
            composeView.createComposition()
        }
    }

    internal fun updateVisible(item: NativeTranscriptItem.Slot): Boolean {
        val previous = bound.value ?: return false
        if (previous.id != item.id || previous.kind != item.kind || !composeView.hasComposition) return false
        Trace.beginSection("HapiNativeTranscript:visibleSlotRevision")
        try {
            bound.value = item
        } finally {
            Trace.endSection()
        }
        return true
    }

    /**
     * Recycle: unmount the content (its saveable state is kept by the shared
     * holder) and dispose the composition, so a parked slot does no recompose
     * work. The view stays pooled; the strategy also disposes on release.
     */
    fun releaseBinding() {
        val previous = bound.value ?: return
        if (composeView.hasComposition) composeView.disposeComposition()
        bound.value = null
        host.onSlotReleased(previous)
    }

    internal fun releaseComposition() {
        if (composeView.hasComposition) composeView.disposeComposition()
    }
}

@Composable
private fun SlotBody(slot: NativeComposeSlot) {
    val item = slot.bound.value ?: return
    // One saveable scope per logical row and card family: a recycled slot never
    // inherits another row's state, and state survives recycling into another
    // pooled slot through the holder shared by the whole chat screen.
    slot.host.saveable.SaveableStateProvider(item.saveKey()) {
        item.content(Modifier)
    }
}
