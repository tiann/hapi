package app.hapi.companion.feature.chat

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import app.hapi.companion.ui.components.HapiToastCard

/**
 * The notice of a stop is a toast on the web (`useStopSession.ts` shows it
 * under its own name, up until it is closed, through `ToastContainer.tsx`):
 * the web's toast card, drawn by [HapiToastCard], with the words the web's
 * notice has, made by [stopNoticeFor].
 *
 * The caller places it: under the status bar's inset and 16px, centred, over
 * everything else. In the conversation it is shown through the toasts' strip
 * like any other, and what follows the stop updates it there in place.
 *
 * Its word to press does what it says and leaves the notice up: what follows
 * the stop is the next thing it says. A touch anywhere else on it closes it.
 */
@Composable
internal fun StopNotice(
    view: StopNoticeView,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    HapiToastCard(
        title = view.title,
        body = view.body,
        actionLabel = view.action?.label,
        onAction = view.action?.onClick,
        onDismiss = onDismiss,
        onClick = onDismiss,
        tag = "stop-notice",
        modifier = modifier,
    )
}
