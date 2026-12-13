package app.hapi.companion.feature.toasts

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import app.hapi.companion.R

/**
 * The words for the toasts the hub sends, in the user's language (web
 * `lib/incoming-toast.ts` + `input-request-toast.ts`, looked up through the
 * app's own string resources). Patterns are the app's own (`%1$s`) for the
 * web's `{agent}` and `{session}`.
 */
internal data class IncomingToastStrings(
    /** `toast.input.title`: `{agent}` asked for input. */
    val inputTitle: String,
    val readyTitle: String,
    /** `toast.ready.body`: `{agent}` is waiting in `{session}`. */
    val readyBody: String,
    val scheduledNotSentTitle: String,
    /** `toast.scheduledNotSent.body`: `{message}` is waiting in `{session}`: the session could not be resumed… */
    val scheduledNotSentBody: String,
    /** `toast.scheduledNotSent.unnamed`: what a message without a preview is called. */
    val scheduledNotSentUnnamed: String,
    val deletedTaskPromptTakenTitle: String,
    val deletedTaskPromptTakenBody: String,
    val pausedTaskPromptTakenTitle: String,
    val pausedTaskPromptTakenBody: String,
    val permissionTitle: String,
    val taskCompleted: String,
    val taskFailed: String,
)

/** [IncomingToastStrings] of [context]'s language. */
internal fun incomingToastStrings(context: Context): IncomingToastStrings = IncomingToastStrings(
    inputTitle = context.getString(R.string.toast_input_title),
    readyTitle = context.getString(R.string.toast_ready_title),
    readyBody = context.getString(R.string.toast_ready_body),
    scheduledNotSentTitle = context.getString(R.string.toast_scheduled_not_sent_title),
    scheduledNotSentBody = context.getString(R.string.toast_scheduled_not_sent_body),
    scheduledNotSentUnnamed = context.getString(R.string.toast_scheduled_not_sent_unnamed),
    deletedTaskPromptTakenTitle = context.getString(R.string.toast_deleted_task_prompt_taken_title),
    deletedTaskPromptTakenBody = context.getString(R.string.toast_deleted_task_prompt_taken_body),
    pausedTaskPromptTakenTitle = context.getString(R.string.toast_paused_task_prompt_taken_title),
    pausedTaskPromptTakenBody = context.getString(R.string.toast_paused_task_prompt_taken_body),
    permissionTitle = context.getString(R.string.toast_permission_title),
    taskCompleted = context.getString(R.string.toast_task_completed),
    taskFailed = context.getString(R.string.toast_task_failed),
)

/** [IncomingToastStrings] of the app's language now. */
@Composable
internal fun incomingToastStrings(): IncomingToastStrings = incomingToastStrings(LocalContext.current)

private val INPUT_REQUEST = Regex("""^(.+)\s+needs your input$""")
private val WAITING_IN = Regex("""^(.+)\s+is waiting in\s+(.+)$""", RegexOption.IGNORE_CASE)
private val SCHEDULED_STUCK = Regex(
    """^(.+)\s+is waiting in\s+(.+):\s+the session could not be resumed\.\s+The hub keeps retrying\.$""",
    RegexOption.IGNORE_CASE,
)

/** The name the hub gives a scheduled message that has no words of its own. */
private const val UNNAMED_MESSAGE = "A scheduled message"

/**
 * What a toast the hub sent says, in the user's language (web
 * `translateIncomingToast`): its title and its body. The hub writes its
 * toasts in English and tells them apart by their title; where the body
 * carries names that belong in the translated sentence (an agent, a session,
 * a message), they are read out of the hub's English sentence. Anything else
 * is shown as it came.
 */
internal fun incomingToast(title: String, body: String, strings: IncomingToastStrings): Pair<String, String> {
    val normalizedTitle = title.trim()
    val normalizedBody = body.trim()
    INPUT_REQUEST.find(normalizedTitle)?.let { return String.format(strings.inputTitle, it.groupValues[1].trim()) to normalizedBody }

    if (normalizedTitle == "Ready for input") {
        val waiting = WAITING_IN.find(normalizedBody)
        if (waiting != null) {
            return strings.readyTitle to String.format(strings.readyBody, waiting.groupValues[1].trim(), waiting.groupValues[2].trim())
        }
        return strings.readyTitle to normalizedBody
    }

    // A scheduled message that came due on a session the hub could not resume. The hub names the
    // message (its first words in quotes, or "A scheduled message" when it has none) and the session,
    // whose name may contain a colon of its own.
    if (normalizedTitle == "Scheduled message not sent") {
        val stuck = SCHEDULED_STUCK.find(normalizedBody)
        if (stuck != null) {
            val message = stuck.groupValues[1].trim()
            return strings.scheduledNotSentTitle to String.format(
                strings.scheduledNotSentBody,
                if (message == UNNAMED_MESSAGE) strings.scheduledNotSentUnnamed else message,
                stuck.groupValues[2].trim(),
            )
        }
        return strings.scheduledNotSentTitle to normalizedBody
    }

    // The hub goes on asking about the prompt of a task that was deleted or paused when no agent process
    // confirmed the cancel. When the process then reports that the agent took that prompt after all, the
    // user hears of it. The hub's sentence names nothing that belongs in the translated one.
    if (normalizedTitle == "Deleted task prompt was taken") {
        return strings.deletedTaskPromptTakenTitle to strings.deletedTaskPromptTakenBody
    }
    if (normalizedTitle == "Paused task prompt was taken") {
        return strings.pausedTaskPromptTakenTitle to strings.pausedTaskPromptTakenBody
    }

    if (normalizedTitle == "Permission Request") return strings.permissionTitle to normalizedBody
    if (normalizedTitle == "Task completed") return strings.taskCompleted to normalizedBody
    if (normalizedTitle == "Task failed") return strings.taskFailed to normalizedBody

    return title to body
}
