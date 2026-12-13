package app.hapi.companion.feature.sessions

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiAlertDialog
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiDialogConfirmButton
import app.hapi.companion.ui.components.HapiDialogDismissButton
import app.hapi.companion.ui.components.HapiIcons
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.data.api.ApiError
import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.AgentAvailabilityEntry
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.BOT_AGENT_FLAVORS
import app.hapi.protocol.wire.BOT_NAME_MAX_LENGTH
import app.hapi.protocol.wire.BOT_PURPOSE_MAX_LENGTH
import app.hapi.protocol.wire.BotSummary
import app.hapi.protocol.wire.BuildCreateBotResult
import app.hapi.protocol.wire.CreateBotDraft
import app.hapi.protocol.wire.CreateBotDraftError
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.buildCreateBotRequest
import app.hapi.protocol.wire.previewBotHomeDir
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.launch

private sealed interface BotAgentAvailabilityUi {
    data object Waiting : BotAgentAvailabilityUi
    data object Loading : BotAgentAvailabilityUi
    data class Ready(val agents: List<AgentAvailabilityEntry>) : BotAgentAvailabilityUi
    data object None : BotAgentAvailabilityUi
    data object UpgradeRequired : BotAgentAvailabilityUi
    data object Failed : BotAgentAvailabilityUi
}

fun availableBotAgents(entries: List<AgentAvailabilityEntry>): List<AgentAvailabilityEntry> {
    val byId = entries.associateBy { it.agent }
    return BOT_AGENT_FLAVORS.mapNotNull { id ->
        byId[id]?.takeIf { it.available }
    }
}

private fun botMachineLabel(machine: Machine): String =
    machine.metadata?.displayName?.takeIf { it.isNotBlank() }
        ?: machine.metadata?.host?.takeIf { it.isNotBlank() }
        ?: machine.id.take(8)

private fun botFlavorLabel(agentId: String): String =
    Flavors.label(agentId)

private fun permissionModesForBotAgent(agentId: String?): List<PermissionMode> =
    when (AgentFlavor.from(agentId)) {
        AgentFlavor.Claude -> PermissionModes.CLAUDE
        else -> emptyList()
    }

@Composable
fun CreateBotDialog(
    machines: List<Machine>,
    checkAgentAvailability: suspend (String) -> AgentAvailabilityResponse,
    onCreateBot: suspend (CreateBotRequest) -> BotSummary,
    onCreated: (BotSummary) -> Unit,
    onDismiss: () -> Unit,
) {
    val tokens = MaterialTheme.hapiTokens
    val scope = rememberCoroutineScope()

    var draft by remember { mutableStateOf(CreateBotDraft()) }
    var showAdvanced by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var errorRes by remember { mutableStateOf<CreateBotDraftError?>(null) }
    var agentError by remember { mutableStateOf(false) }
    var agentState by remember { mutableStateOf<BotAgentAvailabilityUi>(BotAgentAvailabilityUi.Waiting) }
    var availabilityRefreshTick by remember { mutableIntStateOf(0) }

    val onlineMachines = remember(machines) { machines.filter { it.active } }
    val selectedMachine = remember(machines, draft.machineId) {
        draft.machineId?.let { id -> machines.firstOrNull { it.id == id } }
    }
    val machineUnavailable = draft.machineId != null && (selectedMachine == null || !selectedMachine.active)
    val machineOptions = remember(onlineMachines, selectedMachine, machineUnavailable) {
        if (machineUnavailable && selectedMachine != null) onlineMachines + selectedMachine else onlineMachines
    }

    LaunchedEffect(onlineMachines, draft.machineId) {
        if (onlineMachines.isNotEmpty() && (draft.machineId == null || selectedMachine == null)) {
            draft = draft.copy(machineId = onlineMachines.first().id, agent = null, permissionMode = null)
        }
    }

    LaunchedEffect(draft.machineId, machineUnavailable, availabilityRefreshTick) {
        val mid = draft.machineId
        if (mid == null || machineUnavailable) {
            agentState = BotAgentAvailabilityUi.Waiting
            return@LaunchedEffect
        }
        agentState = BotAgentAvailabilityUi.Loading
        try {
            val res = checkAgentAvailability(mid)
            val available = availableBotAgents(res.agents)
            if (available.isEmpty()) {
                agentState = BotAgentAvailabilityUi.None
            } else {
                agentState = BotAgentAvailabilityUi.Ready(available)
                if (draft.agent == null || available.none { it.agent == draft.agent }) {
                    draft = draft.copy(agent = available.first().agent, permissionMode = null)
                }
            }
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            agentState = if (e is ApiError && e.code == "runner_upgrade_required") {
                BotAgentAvailabilityUi.UpgradeRequired
            } else {
                BotAgentAvailabilityUi.Failed
            }
        }
    }

    val homePreview = remember(draft.name) { previewBotHomeDir(draft.name) }
    val permissionModes = remember(draft.agent) { permissionModesForBotAgent(draft.agent) }
    val resolvedError = errorMessage ?: when {
        agentError -> stringResource(R.string.bots_create_error_agent)
        errorRes == CreateBotDraftError.NAME_REQUIRED -> stringResource(R.string.bots_create_error_name_required)
        errorRes == CreateBotDraftError.NAME_TOO_LONG -> pluralStringResource(R.plurals.bots_create_error_name_too_long, BOT_NAME_MAX_LENGTH, BOT_NAME_MAX_LENGTH)
        errorRes == CreateBotDraftError.NAME_CHARS -> stringResource(R.string.bots_create_error_name_chars)
        errorRes == CreateBotDraftError.NAME_SLUG -> stringResource(R.string.bots_create_error_name_slug)
        errorRes == CreateBotDraftError.PURPOSE_TOO_LONG -> pluralStringResource(R.plurals.bots_create_error_purpose_too_long, BOT_PURPOSE_MAX_LENGTH, BOT_PURPOSE_MAX_LENGTH)
        errorRes == CreateBotDraftError.MACHINE -> stringResource(R.string.bots_create_error_machine)
        errorRes == CreateBotDraftError.HOME_DIR -> stringResource(R.string.bots_create_error_home_dir)
        else -> null
    }
    val submitDisabled = busy || draft.machineId == null || machineUnavailable || agentState !is BotAgentAvailabilityUi.Ready
    val createFailedFallback = stringResource(R.string.bots_create_failed)

    HapiAlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text(stringResource(R.string.bots_create_title)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                FieldLabel(stringResource(R.string.bots_create_name))
                HapiTextField(
                    value = draft.name,
                    onValueChange = {
                        errorMessage = null
                        errorRes = null
                        agentError = false
                        draft = draft.copy(name = it)
                    },
                    placeholder = stringResource(R.string.bots_create_name_placeholder),
                    label = stringResource(R.string.bots_create_name),
                    onDone = {},
                    onEscape = { if (!busy) onDismiss() },
                    enabled = !busy,
                    tag = "create-bot-name",
                )

                FieldLabel(stringResource(R.string.bots_create_purpose))
                HapiTextField(
                    value = draft.purpose,
                    onValueChange = {
                        errorMessage = null
                        errorRes = null
                        draft = draft.copy(purpose = it)
                    },
                    placeholder = stringResource(R.string.bots_create_purpose_placeholder),
                    label = stringResource(R.string.bots_create_purpose),
                    onDone = {},
                    onEscape = { if (!busy) onDismiss() },
                    enabled = !busy,
                    tag = "create-bot-purpose",
                )

                FieldLabel(stringResource(R.string.bots_create_machine))
                if (machineOptions.isEmpty()) {
                    Text(
                        text = stringResource(R.string.bots_create_no_machine),
                        fontSize = 12.sp,
                        color = tokens.badgeWarningText,
                    )
                } else {
                    var machineMenuOpen by remember { mutableStateOf(false) }
                    val currentLabel = selectedMachine?.let { m ->
                        if (m.active) botMachineLabel(m) else stringResource(R.string.bots_create_machine_offline_opt, botMachineLabel(m))
                    } ?: stringResource(R.string.bots_create_error_machine)
                    Box {
                        PickerSurface(
                            label = currentLabel,
                            enabled = !busy,
                            onClick = { machineMenuOpen = true },
                            tag = "create-bot-machine",
                        )
                        DropdownMenu(expanded = machineMenuOpen, onDismissRequest = { machineMenuOpen = false }) {
                            machineOptions.forEach { m ->
                                val itemLabel = if (m.active) {
                                    botMachineLabel(m)
                                } else {
                                    stringResource(R.string.bots_create_machine_offline_opt, botMachineLabel(m))
                                }
                                DropdownMenuItem(
                                    text = { Text(itemLabel) },
                                    onClick = {
                                        machineMenuOpen = false
                                        errorMessage = null
                                        errorRes = null
                                        agentError = false
                                        draft = draft.copy(machineId = m.id, agent = null, permissionMode = null)
                                    },
                                )
                            }
                        }
                    }
                    if (machineUnavailable) {
                        Text(
                            text = stringResource(R.string.bots_create_machine_offline),
                            fontSize = 12.sp,
                            color = tokens.badgeWarningText,
                        )
                    }
                }

                when (val aState = agentState) {
                    BotAgentAvailabilityUi.Waiting -> Unit
                    BotAgentAvailabilityUi.Loading -> {
                        FieldLabel(stringResource(R.string.bots_create_agent))
                        Text(stringResource(R.string.bots_create_agent_loading), fontSize = 12.sp, color = MaterialTheme.hapi.hint)
                    }
                    BotAgentAvailabilityUi.UpgradeRequired -> {
                        FieldLabel(stringResource(R.string.bots_create_agent))
                        Text(
                            stringResource(R.string.new_session_error_runner_upgrade_required),
                            fontSize = 12.sp,
                            color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        )
                    }
                    BotAgentAvailabilityUi.Failed -> {
                        FieldLabel(stringResource(R.string.bots_create_agent))
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                stringResource(R.string.new_session_error_agent_availability),
                                fontSize = 12.sp,
                                color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                stringResource(R.string.bots_ledger_retry),
                                fontSize = 12.sp,
                                color = tokens.link,
                                modifier = Modifier.clickable { availabilityRefreshTick++ }.padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    }
                    BotAgentAvailabilityUi.None -> {
                        FieldLabel(stringResource(R.string.bots_create_agent))
                        Text(
                            stringResource(R.string.bots_create_agent_unavailable, BOT_AGENT_FLAVORS.joinToString(", ") { botFlavorLabel(it) }),
                            fontSize = 12.sp,
                            color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        )
                    }
                    is BotAgentAvailabilityUi.Ready -> {
                        FieldLabel(stringResource(R.string.bots_create_agent))
                        if (aState.agents.size == 1 && BOT_AGENT_FLAVORS.size == 1) {
                            Text(
                                stringResource(R.string.bots_create_agent_fixed, botFlavorLabel(aState.agents.first().agent)),
                                fontSize = 12.sp,
                                color = MaterialTheme.hapi.hint,
                            )
                        } else {
                            var agentMenuOpen by remember { mutableStateOf(false) }
                            Box {
                                PickerSurface(
                                    label = draft.agent?.let(::botFlavorLabel) ?: "",
                                    enabled = !busy,
                                    onClick = { agentMenuOpen = true },
                                    tag = "create-bot-agent",
                                )
                                DropdownMenu(expanded = agentMenuOpen, onDismissRequest = { agentMenuOpen = false }) {
                                    aState.agents.forEach { entry ->
                                        DropdownMenuItem(
                                            text = { Text(botFlavorLabel(entry.agent)) },
                                            onClick = {
                                                agentMenuOpen = false
                                                draft = draft.copy(agent = entry.agent, permissionMode = null)
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                if (permissionModes.isNotEmpty()) {
                    FieldLabel(stringResource(R.string.bots_create_permission))
                    var permMenuOpen by remember { mutableStateOf(false) }
                    val selectedModeLabel = draft.permissionMode?.let { wire ->
                        permissionModes.firstOrNull { it.wireId == wire }?.label ?: wire
                    } ?: stringResource(R.string.bots_create_permission_hub_default)
                    Box {
                        PickerSurface(
                            label = selectedModeLabel,
                            enabled = !busy,
                            onClick = { permMenuOpen = true },
                            tag = "create-bot-permission",
                        )
                        DropdownMenu(expanded = permMenuOpen, onDismissRequest = { permMenuOpen = false }) {
                            DropdownMenuItem(
                                text = { Text(stringResource(R.string.bots_create_permission_hub_default)) },
                                onClick = {
                                    permMenuOpen = false
                                    draft = draft.copy(permissionMode = null)
                                },
                            )
                            permissionModes.forEach { mode ->
                                DropdownMenuItem(
                                    text = { Text(mode.label) },
                                    onClick = {
                                        permMenuOpen = false
                                        draft = draft.copy(permissionMode = mode.wireId)
                                    },
                                )
                            }
                        }
                    }
                    Text(
                        text = stringResource(R.string.bots_create_permission_desc),
                        fontSize = 12.sp,
                        color = MaterialTheme.hapi.hint,
                    )
                }

                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable(enabled = !busy) { showAdvanced = !showAdvanced }
                        .padding(vertical = 2.dp)
                        .testTag("create-bot-advanced"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (showAdvanced) HapiIcons.ChevronDown else HapiIcons.Chevron,
                        contentDescription = null,
                        tint = tokens.link,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = stringResource(R.string.bots_create_advanced),
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        color = tokens.link,
                    )
                }

                if (showAdvanced) {
                    FieldLabel(stringResource(R.string.bots_create_home_dir))
                    HapiTextField(
                        value = draft.homeDir,
                        onValueChange = {
                            errorMessage = null
                            errorRes = null
                            draft = draft.copy(homeDir = it)
                        },
                        placeholder = homePreview ?: "",
                        label = stringResource(R.string.bots_create_home_dir),
                        onDone = {},
                        onEscape = { if (!busy) onDismiss() },
                        enabled = !busy,
                        tag = "create-bot-home-dir",
                    )
                    Text(
                        text = when {
                            homePreview != null -> stringResource(R.string.bots_create_home_dir_hint, homePreview)
                            draft.name.trim().isNotEmpty() -> stringResource(R.string.bots_create_home_dir_no_slug)
                            else -> stringResource(R.string.bots_create_home_dir_pending)
                        },
                        fontSize = 12.sp,
                        color = MaterialTheme.hapi.hint,
                    )
                }

                if (resolvedError != null) {
                    Text(
                        text = resolvedError,
                        fontSize = 12.sp,
                        color = if (tokens.isDark) HapiPalette.red400 else HapiPalette.red600,
                        modifier = Modifier.testTag("create-bot-error"),
                    )
                }
            }
        },
        confirmButton = {
            HapiDialogConfirmButton(
                label = stringResource(if (busy) R.string.bots_create_creating else R.string.bots_create_submit),
                variant = HapiButtonVariant.Filled,
                enabled = !submitDisabled,
                modifier = Modifier.testTag("create-bot-submit"),
                onClick = {
                    when (val built = buildCreateBotRequest(draft)) {
                        is BuildCreateBotResult.Err -> {
                            errorRes = built.error
                            errorMessage = null
                            agentError = false
                        }
                        is BuildCreateBotResult.Ok -> {
                            if (agentState !is BotAgentAvailabilityUi.Ready) {
                                agentError = true
                                errorRes = null
                                errorMessage = null
                                return@HapiDialogConfirmButton
                            }
                            busy = true
                            errorMessage = null
                            errorRes = null
                            agentError = false
                            scope.launch {
                                try {
                                    val created = onCreateBot(built.request)
                                    busy = false
                                    onCreated(created)
                                } catch (c: CancellationException) {
                                    throw c
                                } catch (e: Exception) {
                                    busy = false
                                    errorMessage = (e as? ApiError)?.message?.takeIf { it.isNotBlank() }
                                        ?: e.message?.takeIf { it.isNotBlank() }
                                        ?: createFailedFallback
                                }
                            }
                        }
                    }
                },
            )
        },
        dismissButton = {
            HapiDialogDismissButton(
                label = stringResource(R.string.home_cancel),
                enabled = !busy,
                onClick = onDismiss,
            )
        },
    )
}

@Composable
private fun FieldLabel(text: String) {
    Text(
        text = text,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        color = MaterialTheme.hapi.hint,
    )
}

@Composable
private fun PickerSurface(
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
    tag: String,
) {
    val tokens = MaterialTheme.hapiTokens
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .testTag(tag),
        shape = RoundedCornerShape(8.dp),
        color = tokens.bg,
        border = BorderStroke(1.dp, tokens.border),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(text = label, fontSize = 14.sp, color = tokens.fg, modifier = Modifier.weight(1f))
            Icon(
                imageVector = HapiIcons.ChevronDown,
                contentDescription = null,
                tint = MaterialTheme.hapi.hint,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}
