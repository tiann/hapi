package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiToastCard
import app.hapi.protocol.chat.NormalizedMessage
import app.hapi.protocol.chat.ThreadGoal
import app.hapi.protocol.chat.ThreadGoalStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Web `GoalBannerKind`: what became of the session's goal. */
enum class GoalBannerKind { ENTERED, EXITED, CLEARED }

/** Web `GoalBannerState`: which, and the objective it names. */
data class GoalBanner(val kind: GoalBannerKind, val objective: String)

/** Web `AUTO_DISMISS_MS`: how long the banner stays up unless it is closed first. */
const val GOAL_BANNER_AUTO_DISMISS_MS = 5_000L

/** Goal statuses that end goal mode without a thread-goal-cleared event. */
private val TERMINAL_GOAL_STATUSES = setOf(ThreadGoalStatus.COMPLETE, ThreadGoalStatus.BLOCKED)

/** The agent events that set or clear the thread's goal. */
private val GOAL_EVENT_TYPES = setOf("thread-goal-updated", "thread-goal-cleared")

/**
 * The ids of the goal events among [messages], in their order — what tells a goal that changed
 * (a new event) from a goal event that merely left the tail window (it trims its oldest messages).
 */
internal fun goalEventIds(messages: List<NormalizedMessage>): List<String> =
    messages.mapNotNull { (it as? NormalizedMessage.Event)?.takeIf { it.event.type in GOAL_EVENT_TYPES }?.id }

/**
 * Port of web `useGoalModeTransitionBanner` (`components/AssistantChat/
 * GoalModeBanner.tsx`), without React: the banner for the session's goal going
 * from the one seen before ([before]) to [goal] now.
 *  - none → a goal: entered, naming it
 *  - a goal → none: exited, naming the goal that was there
 *  - a goal → complete or blocked, from a status that was neither: cleared
 *
 * Changes of content alone (token usage ticks, pause / resume) say nothing.
 * The first look ([seen] false) only records where things stand: opening a
 * conversation that already has a goal is silent.
 */
internal fun goalModeBanner(before: ThreadGoal?, seen: Boolean, goal: ThreadGoal?): GoalBanner? {
    if (!seen || before == goal) return null
    val was = before
    return when {
        was == null && goal != null -> GoalBanner(GoalBannerKind.ENTERED, goal.objective)
        was != null && goal == null -> GoalBanner(GoalBannerKind.EXITED, was.objective)
        was != null && goal != null && goal.status in TERMINAL_GOAL_STATUSES && was.status !in TERMINAL_GOAL_STATUSES ->
            GoalBanner(GoalBannerKind.CLEARED, goal.objective)
        else -> null
    }
}

/**
 * What the conversation keeps of the banner on its own — the web's `banner`
 * state with its timer: one at a time, each up for [autoDismissMs] unless
 * [dismiss]ed first. [scope] is the view model's UI scope; shown from the
 * pipeline's thread as the goal changes.
 */
internal class GoalBannerState(
    private val scope: CoroutineScope,
    private val autoDismissMs: Long = GOAL_BANNER_AUTO_DISMISS_MS,
) {
    private val mutable = MutableStateFlow<GoalBanner?>(null)
    private var timer: Job? = null

    /** What is up; null when nothing is. */
    val banner: StateFlow<GoalBanner?> = mutable.asStateFlow()

    fun show(banner: GoalBanner) {
        timer?.cancel()
        mutable.value = banner
        timer = scope.launch {
            delay(autoDismissMs)
            mutable.value = null
        }
    }

    fun dismiss() {
        timer?.cancel()
        mutable.value = null
    }
}

/** Web `max-w-sm`: the banner's strip is at most this wide, its 12px margins inside. */
private val BannerMaxWidth = 384.dp

/** Measured on the web (412 × 915): the banner's bottom edge 12 above the composer card's top. */
internal val GoalBannerGapAboveCard = 12.dp

/** The composer column's own padding under its card (`ChatComposer`; web `pt-2 pb-3 px-3`). */
internal val ComposerBottomPadding = 12.dp

private val GoalBannerKind.titleRes: Int
    get() = when (this) {
        GoalBannerKind.ENTERED -> R.string.chat_goal_banner_entered
        GoalBannerKind.EXITED -> R.string.chat_goal_banner_exited
        GoalBannerKind.CLEARED -> R.string.chat_goal_banner_cleared
    }

/**
 * Web `GoalModeBanner`: the web's toast card ([HapiToastCard]) floating over
 * the conversation, [bottom] above what the bottom of the screen leaves to
 * the composer — the caller names the composer card's top and this adds the
 * gap. Like the composer it clears the navigation bar and the keyboard.
 * Across the screen less 12 on either side, at most 384, centred: the card
 * itself is 360 on a 412-wide screen.
 *
 * The card only closes it: by its "x", and — as the app's toasts do — by a
 * touch anywhere on it (on the web only the "x" does; there it goes by itself
 * in five seconds all the same).
 */
@Composable
internal fun GoalModeBanner(
    banner: GoalBanner,
    bottom: Dp,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier
            .fillMaxSize()
            .navigationBarsPadding()
            .imePadding()
            .padding(bottom = bottom + GoalBannerGapAboveCard),
        contentAlignment = Alignment.BottomCenter,
    ) {
        HapiToastCard(
            title = stringResource(banner.kind.titleRes),
            body = banner.objective,
            actionLabel = null,
            onAction = null,
            onDismiss = onDismiss,
            onClick = onDismiss,
            tag = "goal-banner",
            modifier = Modifier
                .widthIn(max = BannerMaxWidth)
                .fillMaxWidth()
                .padding(horizontal = 12.dp),
        )
    }
}
