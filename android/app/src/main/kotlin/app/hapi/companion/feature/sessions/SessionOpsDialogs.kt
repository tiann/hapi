package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Session-op confirmation dialogs (B-M3ce), shared by the session-list sheet
 * and the chat top-bar overflow menu.
 */

/**
 * What Save does with the rename dialog's draft — the web `RenameSessionDialog.handleSubmit` routing.
 */
internal sealed interface RenameSubmit {
    /** Nothing to save: the draft is blank. */
    data object Blocked : RenameSubmit

    /** Web `untouchedTitle`: a manual draft nobody edited closes without a request. */
    data object Close : RenameSubmit

    /** Save [name]: through the summary endpoint when [generated], else as a rename. */
    data class Save(val name: String, val generated: Boolean) : RenameSubmit
}

/**
 * Pure save routing for the rename dialog.
 *
 * - Blank drafts are [RenameSubmit.Blocked].
 * - Only a manual draft nobody typed into is [RenameSubmit.Close]. The web
 *   tracks `draftEdited` separately from the text: a summary-derived title
 *   that was edited and typed back to the same text is still a manual choice,
 *   and must be saved as a rename (`metadata.name`), or the next agent summary
 *   replaces it.
 * - Otherwise the trimmed name is saved. The endpoint follows the web's
 *   `draftSource`, i.e. what changed the draft last: Generate leaves
 *   `draftEdited` alone, so a draft that was typed into and then replaced by
 *   a suggestion still goes to the summary endpoint when one is wired
 *   ([summaryAvailable]); any draft typed after that — or never generated —
 *   is a manual title and goes through rename.
 */
internal fun renameSubmit(
    name: String,
    draftEdited: Boolean,
    generatedDraft: Boolean,
    summaryAvailable: Boolean,
): RenameSubmit {
    val trimmed = name.trim()
    if (trimmed.isEmpty()) return RenameSubmit.Blocked
    if (!draftEdited && !generatedDraft) return RenameSubmit.Close
    return RenameSubmit.Save(trimmed, generated = generatedDraft && summaryAvailable)
}

/**
 * Rename prompt: prefilled text field, confirm disabled while blank (hub: 1–255 chars).
 *
 * When [onSuggestTitle] is present (hub capability `titleSuggestion`) an
 * extra Suggest button appears. It mirrors the web `RenameSessionDialog`
 * save semantics: a draft whose last change was Generate saves via
 * [onConfirmGenerated] (the hub summary), whether or not it was typed into
 * before; anything typed afterwards saves via [onConfirm] (a plain rename).
 * Only a draft nobody touched closes without a request — typing that ends
 * back on the original text still renames, so a summary-derived title
 * survives later agent summaries.
 */
@Composable
fun RenameSessionDialog(
    initialName: String,
    onConfirm: (String) -> Unit,
    onDismiss: () -> Unit,
    onSuggestTitle: (suspend () -> String)? = null,
    onConfirmGenerated: ((String) -> Unit)? = null,
) {
    var name by remember { mutableStateOf(initialName) }
    // Web's draftSource: 'manual' | 'generated'. Typing flips generated → manual,
    // so an edited suggestion saves as a rename, an untouched one as the summary.
    var generatedDraft by remember { mutableStateOf(false) }
    // Web's draftEdited: every keystroke is a manual choice, even one that
    // lands back on the original text.
    var draftEdited by remember { mutableStateOf(false) }
    var generating by remember { mutableStateOf(false) }
    var suggestFailed by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun submit() {
        when (val result = renameSubmit(name, draftEdited, generatedDraft, onConfirmGenerated != null)) {
            RenameSubmit.Blocked -> return
            RenameSubmit.Close -> onDismiss()
            is RenameSubmit.Save -> {
                val summary = onConfirmGenerated
                if (result.generated && summary != null) summary(result.name) else onConfirm(result.name)
                // The caller closes the dialog after wiring its action.
                onDismiss()
            }
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_rename_title)) },
        text = {
            Column {
                OutlinedTextField(
                    value = name,
                    onValueChange = {
                        name = it.take(255)
                        generatedDraft = false
                        draftEdited = true
                        suggestFailed = false
                    },
                    singleLine = true,
                    enabled = !generating,
                    placeholder = { Text(stringResource(R.string.sessions_rename_placeholder)) },
                    isError = suggestFailed,
                    supportingText = if (suggestFailed) {
                        { Text(stringResource(R.string.sessions_rename_suggest_error)) }
                    } else {
                        null
                    },
                )
            }
        },
        confirmButton = {
            TextButton(
                enabled = name.isNotBlank() && !generating,
                onClick = { submit() },
            ) { Text(stringResource(R.string.sessions_action_rename_save)) }
        },
        dismissButton = {
            Row {
                if (onSuggestTitle != null) {
                    TextButton(
                        enabled = !generating,
                        onClick = {
                            scope.launch {
                                generating = true
                                suggestFailed = false
                                try {
                                    val suggested = onSuggestTitle().trim()
                                    if (suggested.isEmpty()) {
                                        suggestFailed = true
                                    } else {
                                        name = suggested.take(255)
                                        generatedDraft = true
                                    }
                                } catch (cancellation: CancellationException) {
                                    throw cancellation
                                } catch (failure: Exception) {
                                    suggestFailed = true
                                } finally {
                                    generating = false
                                }
                            }
                        },
                    ) {
                        Text(
                            if (generating) {
                                stringResource(R.string.sessions_rename_suggesting)
                            } else {
                                stringResource(R.string.sessions_rename_suggest)
                            }
                        )
                    }
                }
                TextButton(
                    enabled = !generating,
                    onClick = onDismiss,
                ) { Text(stringResource(R.string.sessions_cancel)) }
            }
        },
    )
}

/** Delete confirmation — destructive and irreversible on the hub. */
@Composable
fun DeleteSessionDialog(
    sessionTitle: String,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_delete_title)) },
        text = {
            Text(stringResource(R.string.sessions_delete_message, sessionTitle))
        },
        confirmButton = {
            TextButton(onClick = onConfirm) {
                Text(
                    stringResource(R.string.sessions_action_delete),
                    color = MaterialTheme.colorScheme.error,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text(stringResource(R.string.sessions_cancel)) }
        },
    )
}

// -------------------------------------------------------------- previews --

@Preview
@Composable
private fun RenameSessionDialogPreview() {
    HapiTheme {
        RenameSessionDialog(initialName = "Fixture sweep", onConfirm = {}, onDismiss = {})
    }
}

@Preview
@Composable
private fun DeleteSessionDialogPreview() {
    HapiTheme {
        DeleteSessionDialog(sessionTitle = "Fixture sweep", onConfirm = {}, onDismiss = {})
    }
}
