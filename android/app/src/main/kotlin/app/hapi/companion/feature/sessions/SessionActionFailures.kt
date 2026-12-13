package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocal
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.Stable
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.Text

/**
 * A session action that failed after its caller stopped waiting for it (web
 * `lib/sessionActionFailures.ts`): archiving looks done at once and a reopen
 * shows progress, so the failure is the one thing the operator must still
 * hear about — and it is a dialog rather than a toast because the row that
 * started the action need not be the thing that reports it.
 */
internal sealed interface SessionActionFailure {
    val sessionId: String

    /** The hub's sentence when it gave one; null when there is nothing of the hub's to read. */
    val message: String?

    /** The request did not get through at all (web `requestFailureMessage` says what the page says of that). */
    val neverAnswered: Boolean

    /**
     * An archive the hub refused. A group's Archive all that only partly
     * landed carries how many of how many ([failed] of [total], web
     * `dialog.archiveAll.failed`); a single row's leaves both 0 and says the
     * hub's own sentence.
     */
    data class Archive(
        override val sessionId: String,
        override val message: String?,
        override val neverAnswered: Boolean = false,
        val failed: Int = 0,
        val total: Int = 0,
    ) : SessionActionFailure
    data class Reopen(override val sessionId: String, override val message: String?, override val neverAnswered: Boolean = false) : SessionActionFailure
}

/**
 * The app's one queue of them (web `lib/sessionActionFailures.ts`: one store
 * for the whole app, reported to from the list and from a conversation alike).
 */
internal val LocalSessionActionFailures: ProvidableCompositionLocal<SessionActionFailures> = compositionLocalOf { SessionActionFailures() }

/** The failures still to be shown, one after the other, oldest first (web's queue). */
@Stable
internal class SessionActionFailures {
    private val queue = mutableStateListOf<SessionActionFailure>()

    /** The failure to show now, or null. */
    val current: SessionActionFailure? get() = queue.firstOrNull()

    /** How many are waiting, the one being shown included. */
    val size: Int get() = queue.size

    fun report(failure: SessionActionFailure) {
        queue.add(failure)
    }

    /**
     * Drops [failure] (the dialog's Close). Defaults to the one shown, so a
     * Close never skips a failure queued behind it.
     */
    fun dismiss(failure: SessionActionFailure? = current) {
        if (failure != null) queue.remove(failure)
    }
}

/**
 * The one modal that says an archive or a reopen failed (web
 * `SessionActionErrorDialog`: a `ConfirmDialog` with the one word "Close"):
 * the hub's sentence when it gave one; of a request that never got through,
 * what the page says of that; otherwise that the operation failed.
 */
@Composable
internal fun SessionActionFailureDialog(failure: SessionActionFailure, onClose: () -> Unit) {
    // Web `ProjectGroupRow`: a partly-landed Archive all says how many of how
    // many the hub did not confirm — the rows already read as archived, so one
    // row's sentence would speak for all of them.
    val batch = (failure as? SessionActionFailure.Archive)?.takeIf { it.total > 0 }
    val description = when {
        batch != null -> stringResource(R.string.sessions_archive_all_failed, batch.failed, batch.total)
        else -> failure.message
            ?: stringResource(if (failure.neverAnswered) R.string.request_unreachable else R.string.dialog_error_default)
    }
    HapiAlertDialog(
        onDismissRequest = onClose,
        title = {
            Text(
                stringResource(
                    if (failure is SessionActionFailure.Archive) R.string.dialog_archive_error else R.string.dialog_reopen_error_title,
                ),
            )
        },
        text = {
            // The web's description sits 8px under the title (`mt-2`) and reads from the left.
            Box(Modifier.padding(top = 8.dp)) {
                Text(text = description, style = MaterialTheme.typography.bodyMedium.copy(textAlign = TextAlign.Start))
            }
        },
        // The web's plain confirm dialog: its one button is the secondary look.
        confirmButton = {
            HapiDialogConfirmButton(stringResource(R.string.dialog_close), onClick = onClose, variant = HapiButtonVariant.Secondary)
        },
    )
}
