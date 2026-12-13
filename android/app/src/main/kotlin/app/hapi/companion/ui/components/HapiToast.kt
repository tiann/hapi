package app.hapi.companion.ui.components

import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.dismiss
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTypography
import app.hapi.companion.ui.theme.hapiTokens
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * The app's toasts (web `ToastProvider`, once at the root of the app): every page shows into
 * this one strip, and [AppToasts] draws it over whatever page is up — a toast said in the list
 * is still up when a conversation is opened within its six seconds, as on the web.
 * Composed without a provider, it is one state of its own, so a page or a test still has a strip to show into.
 */
val LocalHapiToasts: ProvidableCompositionLocal<HapiToastHostState> = staticCompositionLocalOf { HapiToastHostState() }

/** How long a toast stays up unless the one showing it says otherwise (web `TOAST_DURATION_MS`). */
const val HAPI_TOAST_DURATION_MS: Long = 6_000

/** Web `max-w-sm`: a toast is at most this wide. */
private val ToastMaxWidth = 384.dp
private val ToastShape = RoundedCornerShape(8.dp)

/** How far a card lifted too little to be dismissed takes to come back (ms). */
private const val ToastSettleMs = 150

/**
 * How far up a card has to be lifted to be taken away: a third of itself, but never more than
 * this, so a tall one (a long body under its title) is no harder to dismiss than a short one.
 */
private val ToastLiftAway = 32.dp

/** A word to press in a toast (web `action: { label, onClick }`). */
class HapiToastAction(val label: String, val onClick: () -> Unit)

/**
 * What a toast says and does (web `Toast` of `lib/toast-context.tsx`).
 *
 * @property[key] the name the one showing it gave it: shown again under the same name it takes
 * the place of the one there, timer and all — a notice that changes as it goes is one toast,
 * not a line of them.
 * @property[durationMs] how long it stays up: [HAPI_TOAST_DURATION_MS] unless said otherwise,
 * `null` until it is closed.
 * @property[action] a word to press in it; pressing it closes the toast, then does what
 * it says — unless [actionDismisses] says otherwise.
 * @property[onClick] what a touch on the toast itself does, once it has closed it (the web's
 * goes to the session the toast is about). A finger that has moved on the card is not that
 * touch: only a deliberate tap opens it.
 */
class HapiToastWords(
    val title: String,
    /** What is said under the title; nothing when empty (the web renders an empty block there all the same). */
    val body: String = "",
    val key: String? = null,
    val durationMs: Long? = HAPI_TOAST_DURATION_MS,
    val action: HapiToastAction? = null,
    /** Whether pressing the word closes the toast first, as the web's does. The notice of a stop keeps its place: what the word does is the next thing it says. */
    val actionDismisses: Boolean = true,
    val onClick: () -> Unit = {},
)

/** One toast as it is up: what it says, under its id (web `Toast` with its `id`). */
class HapiToastUp(val id: String, val words: HapiToastWords)

/** What times a toast's stay (the web's `setTimeout`): the app's runs on the main dispatcher; a test's is turned by hand. */
fun interface HapiToastTimer {
    /** Runs [action] once [delayMs] have passed, unless what this returns is called first. */
    fun after(delayMs: Long, action: () -> Unit): () -> Unit

    companion object {
        private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

        /** The app's. */
        val Main: HapiToastTimer = HapiToastTimer { delayMs, action ->
            val timer = scope.launch {
                delay(delayMs)
                action()
            }
            timer::cancel
        }
    }
}

/**
 * The toasts that are up, for whoever draws them with [HapiToastHost] (web
 * `ToastProvider`): shown in the order they came, each taken down when its
 * time is up, by a touch on it, by a drag up (the phone's way of closing a
 * notification), or by whoever shows one under the same name.
 */
@Stable
class HapiToastHostState(private val timer: HapiToastTimer = HapiToastTimer.Main) {
    private val lock = Any()
    private val nextId = AtomicLong()
    /** By toast id: the timer of the toast up under it, and what tells whether a timer that went off is still that toast's. */
    private val timers = HashMap<String, Timer>()

    private class Timer(val token: Any, val cancel: () -> Unit)

    private val mutableToasts = mutableStateOf<List<HapiToastUp>>(emptyList())

    /** What is up, the first shown first. */
    val toasts: List<HapiToastUp> get() = mutableToasts.value

    /** Puts one up and returns its id: a new one at the end, or in place of the one shown under the same name. */
    fun show(words: HapiToastWords): String {
        val id = words.key?.let { "named:$it" } ?: "toast-${nextId.incrementAndGet()}"
        synchronized(lock) {
            timers.remove(id)?.cancel?.invoke()
            val up = mutableToasts.value
            mutableToasts.value =
                if (up.none { it.id == id }) up + HapiToastUp(id, words)
                else up.map { if (it.id == id) HapiToastUp(id, words) else it }
            // Up until it is closed when it has no time of its own.
            words.durationMs?.let { duration ->
                val token = Any()
                // A timer that went off while its toast was being shown again under the same name is
                // not the new one's, and takes nothing down (as one clock's callbacks never overlap on the web).
                timers[id] = Timer(token, timer.after(duration) { dismissIf(id, token) })
            }
        }
        return id
    }

    private fun dismissIf(id: String, token: Any) {
        synchronized(lock) {
            if (timers[id]?.token === token) dismissId(id)
        }
    }

    /** Takes down the toast with this id, if it is up. */
    fun dismissId(id: String) {
        synchronized(lock) {
            timers.remove(id)?.cancel?.invoke()
            val up = mutableToasts.value
            if (up.any { it.id == id }) mutableToasts.value = up.filterNot { it.id == id }
        }
    }

    /** Takes down the toast shown under this name, if it is up (web `dismissToast(key)`). */
    fun dismiss(key: String) = dismissId("named:$key")

    /** Takes them all down. */
    fun dismissAll() {
        synchronized(lock) {
            timers.values.forEach { it.cancel() }
            timers.clear()
            mutableToasts.value = emptyList()
        }
    }
}

/**
 * The web's strip of toasts (`ToastContainer.tsx`: `fixed inset-x-0
 * top-[calc(env(safe-area-inset-top)+1rem)] z-50 flex flex-col items-center
 * gap-2 px-3`): across the whole width under the status bar's inset and 16,
 * each toast centred and as wide as the screen less its 12px margins allow,
 * at most 384, 8 between them, the first shown on top. The caller places the
 * strip over everything else. With nothing up it draws nothing.
 */
@Composable
fun HapiToastHost(state: HapiToastHostState, modifier: Modifier = Modifier) {
    // Read in composition: what is up is a snapshot state, so the strip follows it.
    val toasts = state.toasts
    if (toasts.isEmpty()) return
    Column(
        modifier = modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(top = 16.dp, start = 12.dp, end = 12.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Keyed by the toast itself: one shown again under the same name takes the other's
        // place as a whole new toast, dragging nothing of its state with it (a drag left
        // half-done does not lift the one that replaced it).
        for (toast in toasts) key(toast) {
            HapiToast(toast, onDismiss = { state.dismissId(toast.id) })
        }
    }
}

/**
 * One toast as the web's container draws it: its card, closed when its time is
 * up, by a touch on it, by a drag up, or by its word.
 */
@Composable
private fun HapiToast(toast: HapiToastUp, onDismiss: () -> Unit) {
    val words = toast.words
    HapiToastCard(
        title = words.title,
        body = words.body,
        actionLabel = words.action?.label,
        onAction = words.action?.let { action ->
            { if (words.actionDismisses) onDismiss(); action.onClick() }
        },
        onDismiss = onDismiss,
        onClick = { onDismiss(); words.onClick() },
        tag = "toast",
        // A toast of the strip is closed the phone's way: dragged up.
        dragToDismiss = true,
    )
}

/**
 * The web's toast card (`components/ui/Toast.tsx`): as wide as the screen
 * less its 12px margins and at most 384px, with a 1px border, its title in
 * 14px semibold, what is to be said of it underneath in the hint's colour, a
 * word to press at the top right and an "x" to close it after that. A touch
 * anywhere on it closes it, as on the web; [onClick] is what else that touch
 * does, once it has.
 *
 * The app's own toasts ([dragToDismiss]) are closed the way a notification
 * on a phone is, instead of by the web's "x": dragged straight up — the card
 * follows the finger, and a third of itself lifted (at most 32dp) takes it
 * away. A finger that moves at all is not the touch that opens it, so a drag that lifts too
 * little (or sideways, or down) neither opens nor takes it down; the card
 * comes back. What cannot drag — accessibility — has the standard "dismiss"
 * action instead of the "x" it cannot see. The banners that share this card
 * keep the web's way altogether.
 *
 * The word to press is 24 high as on the web, but takes a finger over the
 * card's whole height beside what it says — the web's is 24 high for a mouse.
 * Pressed, it is the subtle background, as the web's is when hovered.
 *
 * The shadow is the web's `shadow-lg` (`0 10px 15px -3px` black at a tenth),
 * drawn as one blurred copy of the card ([softShadow]): Material's elevation
 * is lit from above the screen and reads as a smudge under a hairline-bordered
 * surface.
 *
 * [tag] tells the test tags apart: a toast's own are `toast…`, the notice of a
 * stop's `stop-notice…`.
 */
@Composable
internal fun HapiToastCard(
    title: String,
    body: String,
    actionLabel: String?,
    onAction: (() -> Unit)?,
    onDismiss: () -> Unit,
    onClick: () -> Unit,
    tag: String,
    modifier: Modifier = Modifier,
    /** Whether the finger may take the card away by dragging it up (the app's toasts do; the web's banners do not). */
    dragToDismiss: Boolean = false,
) {
    val tokens = MaterialTheme.hapiTokens
    // How far the finger has lifted the card (px, negative going up; 0 = in place), and the
    // job that brings it back when the finger let go without taking it away. The card follows
    // the finger while it is on it; the whole card is keyed by its toast in [HapiToastHost],
    // so one shown again under the same name starts back in place.
    var lifted by remember { mutableFloatStateOf(0f) }
    var comingBack by remember { mutableStateOf<Job?>(null) }
    val scope = rememberCoroutineScope()
    val currentOnDismiss by rememberUpdatedState(onDismiss)
    Box(
        contentAlignment = Alignment.TopCenter,
        modifier = modifier
            .widthIn(max = ToastMaxWidth)
            .fillMaxWidth()
            // The card follows the finger: an offset in the placement, so what it covers moves with it.
            .offset { IntOffset(0, lifted.roundToInt()) }
            .drawWithCache { softShadow(tokens.bg, 8.dp, Color.Black.copy(alpha = 0.10f), blur = 15.dp, offsetY = 10.dp) }
            .clip(ToastShape)
            .background(tokens.bg)
            .border(1.dp, tokens.border, ToastShape)
            // The card itself only closes the toast: no ripple of its own.
            .clickable(interactionSource = null, indication = null, onClick = onClick)
            .then(
                if (dragToDismiss) {
                    // Dragging beats touching: from the touch slop on, the moves are consumed
                    // here, which is what tells the card's own (and the word's) tap not to
                    // happen — a finger that has moved, in any direction, no longer opens
                    // the conversation the toast is about.
                    Modifier.pointerInput(Unit) {
                        var travel = Offset.Zero
                        detectDragGestures(
                            onDragStart = {
                                comingBack?.cancel()
                                travel = Offset(0f, lifted)
                            },
                            onDrag = { change, dragAmount ->
                                change.consume()
                                travel += dragAmount
                                // Follow an upward drag, but never dismiss a
                                // mostly horizontal gesture that drifts up.
                                lifted = if (-travel.y > abs(travel.x)) travel.y else 0f
                            },
                            onDragEnd = {
                                // A third of the card, at most [ToastLiftAway]: a tall one is not
                                // harder to take away than a short one.
                                val away = min(size.height / 3f, ToastLiftAway.toPx())
                                if (-lifted > away) {
                                    currentOnDismiss()
                                } else {
                                    comingBack = settleBack(scope, lifted) { lifted = it }
                                }
                            },
                            onDragCancel = { comingBack = settleBack(scope, lifted) { lifted = it } },
                        )
                    }
                } else {
                    Modifier
                },
            )
            .testTag(tag)
            // Web: the toasts sit in an `aria-live="polite"` strip with `role="status"`.
            .semantics {
                liveRegion = LiveRegionMode.Polite
                // No "x" to see: what cannot drag still has a way to close it.
                if (dragToDismiss) dismiss { currentOnDismiss(); true }
            },
    ) {
        // The 1px border is inside the card, so each part's padding is 13 from the card's
        // edge (the web's 12) — each part's own, so that the word to press reaches the
        // card's whole height.
        Row(
            modifier = Modifier.padding(horizontal = 13.dp).height(IntrinsicSize.Max).testTag("$tag-inner"),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(Modifier.weight(1f).padding(vertical = 13.dp).testTag("$tag-words")) {
                Text(
                    text = title,
                    style = HapiTypography.wholeLines(MaterialTheme.typography.bodyMedium).copy(fontWeight = FontWeight.SemiBold),
                    color = tokens.fg,
                    modifier = Modifier.testTag("$tag-title"),
                )
                // The web's body is a block with 4 above it, there when empty too: a toast
                // with a title alone is 24 tall within the padding, as on the web.
                Spacer(Modifier.height(4.dp))
                if (body.isNotEmpty()) {
                    Text(
                        text = body,
                        style = HapiTypography.wholeLines(HapiTypography.caption),
                        color = tokens.hint,
                        modifier = Modifier.testTag("$tag-body"),
                    )
                }
            }
            if (actionLabel != null && onAction != null) {
                ToastWord(actionLabel, onAction, tokens.link, tokens.subtleBg, tag)
            }
            // Web: the close button is the letter "x" itself, in the hint's colour. The app's
            // toasts have no "x" to aim at: a drag up (or accessibility's dismiss) closes them.
            if (!dragToDismiss) {
                Text(
                    text = "x",
                    style = HapiTypography.wholeLines(HapiTypography.caption),
                    color = tokens.hint,
                    modifier = Modifier.padding(vertical = 13.dp).testTag("$tag-close"),
                )
            }
        }
    }
}

/**
 * Brings a card back that was lifted too little to be taken away, unless another
 * drag cancels it first.
 */
private fun settleBack(scope: CoroutineScope, from: Float, set: (Float) -> Unit): Job = scope.launch {
    animate(initialValue = from, targetValue = 0f, animationSpec = tween(ToastSettleMs)) { value, _ -> set(value) }
}

/**
 * The toast's word to press (web `rounded-md px-2 py-1 text-xs font-semibold
 * text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)]`): the word's own
 * box is 24 high and 8 from the word on either side, as on the web.
 */
@Composable
private fun ToastWord(label: String, onClick: () -> Unit, ink: Color, pressedBg: Color, tag: String) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    Box(
        contentAlignment = Alignment.TopCenter,
        modifier = Modifier
            .fillMaxHeight()
            .clickable(interactionSource = interaction, indication = null, role = Role.Button, onClick = onClick)
            .testTag("$tag-action")
            .padding(vertical = 13.dp),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier
                .height(24.dp)
                .clip(RoundedCornerShape(6.dp))
                .background(if (pressed) pressedBg else Color.Transparent)
                .testTag("$tag-word")
                .padding(horizontal = 8.dp),
        ) {
            Text(
                text = label,
                style = HapiTypography.wholeLines(HapiTypography.caption).copy(fontWeight = FontWeight.SemiBold),
                color = ink,
                maxLines = 1,
            )
        }
    }
}
