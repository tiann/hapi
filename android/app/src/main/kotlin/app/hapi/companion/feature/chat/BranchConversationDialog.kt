package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.modelUnavailableReason
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.catalog.CatalogOption
import app.hapi.protocol.wire.BranchConversationRequest
import app.hapi.protocol.wire.branchRequestModel
import java.util.UUID
import kotlinx.coroutines.launch

/**
 * One model the branch can be created on. A row the machine cannot use is
 * listed, [disabled], with the hub's code of why ([disabledReason]) for the
 * dialog to put in words; [group] is the gateway the model lives on, when the
 * hub's catalog named it — rows of one gateway sit under its name (web
 * `ModelSelectorOption`'s `group`).
 */
data class BranchModelOption(
    val id: String,
    val label: String,
    val disabled: Boolean = false,
    val group: String? = null,
    val disabledReason: String? = null,
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BranchConversationDialog(
    sourceAgent: String,
    messageLocalId: String? = null,
    messageId: String? = null,
    loadModels: suspend (agent: String) -> Result<List<BranchModelOption>>,
    onSubmit: suspend (BranchConversationRequest) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val tokens = MaterialTheme.hapiTokens
    var agent by remember { mutableStateOf(if (sourceAgent == "codex") "codex" else "claude") }
    var selectedModel by remember { mutableStateOf("") }
    var boundary by remember { mutableStateOf("before") }
    var workspace by remember { mutableStateOf("current") }
    var instruction by remember { mutableStateOf("") }
    var pending by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var modelOptions by remember { mutableStateOf<List<BranchModelOption>>(emptyList()) }
    var modelsLoading by remember { mutableStateOf(false) }
    var modelsError by remember { mutableStateOf<String?>(null) }
    var lastFingerprint by remember { mutableStateOf<String?>(null) }
    var lastRequestId by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(agent) {
        modelsLoading = true
        modelsError = null
        loadModels(agent)
            .onSuccess { list ->
                modelOptions = list
                if (selectedModel.isNotEmpty() && list.none { it.id == selectedModel && !it.disabled }) {
                    selectedModel = ""
                }
            }
            .onFailure { err ->
                modelOptions = emptyList()
                modelsError = err.message
            }
        modelsLoading = false
    }

    HapiAlertDialog(
        onDismissRequest = { if (!pending) onDismiss() },
        title = { Text(stringResource(R.string.branch_title)) },
        text = {
            Text(
                text = stringResource(R.string.branch_description),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.hapi.hint,
            )
        },
        // The form is the dialog's body (`content`): the component scrolls it inside three quarters of the window
        // and keeps the buttons under it, where the `text` slot — unbounded — pushed them off the phone once the
        // model list named every model instead of the first eight.
        content = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("branch-conversation-dialog"),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (messageLocalId != null || messageId != null) {
                    SectionTitle(stringResource(R.string.branch_boundary))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(
                            selected = boundary == "before",
                            onClick = { if (!pending) boundary = "before" },
                            label = { Text(stringResource(R.string.branch_before)) },
                        )
                        FilterChip(
                            selected = boundary == "after",
                            onClick = { if (!pending) boundary = "after" },
                            label = { Text(stringResource(R.string.branch_after)) },
                        )
                    }
                } else {
                    Text(
                        text = stringResource(R.string.branch_current),
                        style = MaterialTheme.typography.bodySmall,
                        color = tokens.fg,
                    )
                }

                SectionTitle(stringResource(R.string.branch_harness))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = agent == "claude",
                        onClick = {
                            if (!pending && agent != "claude") {
                                agent = "claude"
                                selectedModel = ""
                            }
                        },
                        label = { Text("Claude Code") },
                    )
                    FilterChip(
                        selected = agent == "codex",
                        onClick = {
                            if (!pending && agent != "codex") {
                                agent = "codex"
                                selectedModel = ""
                            }
                        },
                        label = { Text("Codex") },
                    )
                }

                SectionTitle(stringResource(R.string.branch_model))
                // The dialog's own first row for the default, in the page's language (the hub knows no model called
                // `auto`, so a branch never asks for one), then every model the list has — not the first few — each
                // under its gateway, a row this machine cannot use greyed out with the reason beside it (web
                // `BranchConversationDialog`: the same list the new-session form reads, by `<optgroup>`).
                val defaultLabel = stringResource(R.string.branch_default_model)
                val modelRows = remember(modelOptions, defaultLabel) {
                    listOf(CatalogOption(value = null, label = defaultLabel)) + modelOptions.map { opt ->
                        CatalogOption(
                            value = opt.id,
                            label = opt.label,
                            group = opt.group,
                            enabled = !opt.disabled,
                            unavailableReason = opt.disabledReason,
                        )
                    }
                }
                val context = LocalContext.current
                ModelPickerRows(
                    options = modelRows,
                    isSelected = { option -> if (option.value == null) selectedModel.isEmpty() else selectedModel == option.value },
                    pickEnabled = { option -> !pending && !modelsLoading && option.enabled },
                    disabledReason = { option -> modelUnavailableReason(context, option.unavailableReason) },
                    onPick = { option -> if (!pending) selectedModel = option.value.orEmpty() },
                    gatewayReason = { code -> modelUnavailableReason(context, code) },
                )
                modelsError?.let { msg ->
                    Text(
                        text = msg.ifBlank { stringResource(R.string.branch_models_error) },
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.hapi.hint,
                    )
                }

                SectionTitle(stringResource(R.string.branch_workspace))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = workspace == "current",
                        onClick = { if (!pending) workspace = "current" },
                        label = { Text(stringResource(R.string.branch_current_workspace)) },
                    )
                    FilterChip(
                        selected = workspace == "worktree",
                        onClick = { if (!pending) workspace = "worktree" },
                        label = { Text(stringResource(R.string.branch_worktree)) },
                    )
                }
                Text(
                    text = stringResource(R.string.branch_files_notice),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.hapi.hint,
                )

                SectionTitle(stringResource(R.string.branch_instruction))
                OutlinedTextField(
                    value = instruction,
                    onValueChange = { if (it.length <= 16_000) instruction = it },
                    placeholder = { Text(stringResource(R.string.branch_instruction_hint)) },
                    enabled = !pending,
                    minLines = 3,
                    maxLines = 5,
                    modifier = Modifier.fillMaxWidth().testTag("branch-instruction-input"),
                )

                error?.let { errMsg ->
                    Text(
                        text = errMsg,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
            }
        },
        confirmButton = {
            val trimmed = instruction.trim()
            val fallbackErr = stringResource(R.string.branch_create_failed)
            HapiDialogConfirmButton(
                label = stringResource(if (pending) R.string.branch_creating else R.string.branch_create),
                enabled = !pending && trimmed.isNotEmpty(),
                onClick = {
                    val model = branchRequestModel(selectedModel)
                    val fingerprint = "$agent|$model|$boundary|$workspace|$messageLocalId|$messageId|$trimmed"
                    val requestId = if (lastFingerprint == fingerprint && lastRequestId != null) {
                        lastRequestId!!
                    } else {
                        UUID.randomUUID().toString().also {
                            lastFingerprint = fingerprint
                            lastRequestId = it
                        }
                    }
                    pending = true
                    error = null
                    scope.launch {
                        try {
                            onSubmit(
                                BranchConversationRequest(
                                    requestId = requestId,
                                    messageLocalId = messageLocalId,
                                    messageId = messageId,
                                    boundary = boundary,
                                    agent = agent,
                                    model = model,
                                    workspace = workspace,
                                    instruction = trimmed,
                                ),
                            )
                        } catch (e: Exception) {
                            error = e.message?.takeIf { it.isNotBlank() } ?: fallbackErr
                        } finally {
                            pending = false
                        }
                    }
                },
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.home_cancel),
                enabled = !pending,
                onClick = onDismiss,
            )
        },
    )
}

@Composable
private fun SectionTitle(text: String) {
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        fontWeight = FontWeight.SemiBold,
        color = MaterialTheme.hapiTokens.fg,
    )
}
