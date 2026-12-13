package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.hapi

/**
 * Rename a directory group (web `RenameGroupDialog`): the name in a field,
 * one sentence under it saying the directory does not change and that an
 * empty field goes back to the directory's own name, and Cancel / Save in
 * the footer. Nothing is asked of the hub — the name is this client's
 * (`groupSettings`), so saving is immediate.
 */
@Composable
fun RenameGroupDialog(
    currentName: String,
    /** The directory the group stands for; null (or blank) leaves the hint's path out. */
    directory: String?,
    onConfirm: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    var name by remember { mutableStateOf(currentName) }

    fun submit() {
        val trimmed = name.trim()
        // Web: a cleared field is a null rename — back to the directory's own name.
        onConfirm(trimmed.ifEmpty { null })
        onDismiss()
    }

    HapiAlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(stringResource(R.string.sessions_group_rename_title)) },
        text = {
            // The web's form is `mt-4` and its parts 16px apart (`gap-4`).
            Column(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                HapiTextField(
                    value = name,
                    onValueChange = { name = it.take(255) },
                    enabled = true,
                    placeholder = stringResource(R.string.sessions_group_rename_placeholder),
                    label = stringResource(R.string.sessions_group_rename_title),
                    tag = "rename-group-field",
                    onDone = { submit() },
                    onEscape = onDismiss,
                    modifier = Modifier.fillMaxWidth(),
                    maxLength = 255,
                    autoFocus = true,
                )
                if (!directory.isNullOrBlank()) {
                    Text(
                        text = stringResource(R.string.sessions_group_rename_hint, directory),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        },
        confirmButton = {},
        // Cancel at the start of the row, Save at its end (web's `justify-between`).
        footer = {
            Box(Modifier.weight(1f)) {
                HapiDialogDismissButton(stringResource(R.string.sessions_cancel), onClick = onDismiss)
            }
            HapiDialogConfirmButton(stringResource(R.string.sessions_group_rename_save), onClick = { submit() })
        },
    )
}
