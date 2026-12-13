package app.hapi.companion.feature.settings

import androidx.annotation.StringRes
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import app.hapi.companion.ui.components.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import app.hapi.companion.R
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.HapiButtonSize
import app.hapi.companion.ui.components.HapiButtonVariant
import app.hapi.companion.ui.components.HapiTextField
import app.hapi.companion.ui.components.HapiTextFieldSize
import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.hapi
import app.hapi.companion.ui.theme.hapiTokens
import app.hapi.protocol.wire.MACHINE_DISPLAY_NAME_MAX_LENGTH
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.SessionRestartStaleJob
import kotlinx.coroutines.launch

/**
 * Machines settings screen (web `/settings/machines` twin): online runners
 * from the live machine store, tap-a-name inline rename with the web save
 * semantics (unchanged draft = no request, empty name = back to hostname,
 * failure keeps the editor open with an inline error).
 *
 * P6p: for the hub's owner the page also counts the sessions that are online
 * ("N online sessions") and offers to restart them — all of them from the
 * header, one machine's from its row — through the run dialog below. Anyone
 * else sees neither the line nor the button, as on the web, and the hub's own
 * `403` stays the real enforcement.
 */
@Composable
fun MachinesScreen(
    viewModel: MachinesViewModel,
    onBack: () -> Unit,
    /**
     * The hub's agent model configuration state per machine, by machine id
     * (web `AgentModelConfigMachineStatus.state`); null/absent hides that
     * row's badge. The web shows it only to the owner — the caller decides,
     * as the web's token-namespace check does.
     */
    modelConfigStates: Map<String, String> = emptyMap(),
    /** Opens the model settings page from a badge (web navigates to `/settings/models`); null leaves the badge inert. */
    onOpenModelConfig: (() -> Unit)? = null,
    /** Whether this account is the hub's owner (`ns: "default"`): the web's gate for the restart controls. */
    isOwner: Boolean = false,
) {
    val machines by viewModel.machines.collectAsState()
    val online by viewModel.online.collectAsState()
    val restart by viewModel.restart.state.collectAsState()
    val scope = rememberCoroutineScope()

    MachinesScreenContent(
        machines = machines,
        online = online,
        restart = restart,
        isOwner = isOwner,
        onBack = onBack,
        onRename = viewModel::rename,
        modelConfigStates = modelConfigStates,
        onOpenModelConfig = onOpenModelConfig,
        machineName = viewModel::machineName,
        sessionName = viewModel::sessionName,
        onAskAll = { viewModel.restart.ask() },
        onAskMachine = { machineId -> viewModel.restart.ask(listOf(machineId)) },
        onStart = { includeBusy -> scope.launch { viewModel.restart.start(includeBusy) } },
        onCancel = { scope.launch { viewModel.restart.cancel() } },
        onRetryFailed = { scope.launch { viewModel.restart.retryFailed() } },
        onResumeWatching = viewModel.restart::resumeWatching,
        onPreviewPlan = viewModel.restart::previewPlan,
        onClearStaleMeter = { meter -> scope.launch { viewModel.restart.clearStaleMeter(meter) } },
        onDismiss = viewModel.restart::dismiss,
    )
}

/**
 * The page as it is drawn, with every fact handed in: the machines, the
 * sessions that are online, the run (if one is up) and whether this account is
 * the hub's owner. [MachinesScreen] collects those from its view model; a test
 * (or a preview) hands them over as they are.
 */
@Composable
internal fun MachinesScreenContent(
    machines: List<Machine>,
    online: OnlineSessions,
    restart: RestartSessionsState,
    isOwner: Boolean,
    onBack: () -> Unit,
    onRename: suspend (machineId: String, draft: String) -> RenameOutcome,
    modelConfigStates: Map<String, String> = emptyMap(),
    onOpenModelConfig: (() -> Unit)? = null,
    machineName: (String) -> String? = { null },
    sessionName: (String) -> String? = { null },
    onAskAll: () -> Unit = {},
    onAskMachine: (String) -> Unit = {},
    onStart: (Boolean) -> Unit = {},
    onCancel: () -> Unit = {},
    onRetryFailed: () -> Unit = {},
    onResumeWatching: () -> Unit = {},
    /** Ticking the confirm's box asks the hub's plan again with it (P6s). */
    onPreviewPlan: (Boolean) -> Unit = {},
    /** Removes one stale background-job record the plan named (P6s). */
    onClearStaleMeter: (SessionRestartStaleJob) -> Unit = {},
    onDismiss: () -> Unit = {},
) {
    // The restart controls stand down while a run of this page's own is open (web `restart.stage === 'idle'`).
    val idle = restart.stage == RestartStage.IDLE

    SettingsPage(
        title = stringResource(R.string.settings_machines),
        onBack = onBack,
        description = stringResource(R.string.settings_machines_summary),
    ) {
        if (isOwner) {
            RestartAllHeader(
                onlineCount = online.total,
                enabled = online.total > 0 && idle,
                onRestartAll = onAskAll,
            )
        }
        MachineListContent(
            machines = machines,
            onRename = onRename,
            modelConfigStates = modelConfigStates,
            onOpenModelConfig = onOpenModelConfig,
            onlineOf = online::countFor,
            // The button is there whatever the run is doing and says so with `disabled`: one that vanishes moves the
            // row and takes the focus with it (web `restartDisabled`, 2026-12-11 audit; ported in P6t).
            onRestartMachine = if (isOwner) onAskMachine else null,
            restartEnabled = idle,
        )
    }

    RestartSessionsDialog(
        state = restart,
        // What this ask would take: the page's online sessions, or one machine's.
        onlineCount = restart.machineIds?.sumOf { machineId -> online.countFor(machineId) } ?: online.total,
        machineName = machineName,
        sessionName = sessionName,
        onStart = onStart,
        onCancel = onCancel,
        onRetryFailed = onRetryFailed,
        onResumeWatching = onResumeWatching,
        onPreviewPlan = onPreviewPlan,
        onClearStaleMeter = onClearStaleMeter,
        onDismiss = onDismiss,
    )
}

/**
 * The page's head line and its button (web `settings.machines.restartAll.onlineCount`
 * + `.button`): what the button would take is said before the confirm is, so the
 * count is never the first thing the operator sees of it. The line is the page's
 * status line (`role="status"`), and the button stands down while a run is open.
 */
@Composable
private fun RestartAllHeader(onlineCount: Int, enabled: Boolean, onRestartAll: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = stringResource(R.string.restart_all_online_count, onlineCount),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.hapi.hint,
            modifier = Modifier
                .weight(1f)
                .testTag("restart-online-count")
                // The web's `role="status"`: a count that changes as sessions come and go says itself, politely.
                .semantics { liveRegion = LiveRegionMode.Polite },
        )
        HapiButton(
            label = stringResource(R.string.restart_all_button),
            onClick = onRestartAll,
            enabled = enabled,
            variant = HapiButtonVariant.Outline,
            size = HapiButtonSize.Small,
            modifier = Modifier.testTag("restart-all-button"),
        )
    }
}

/** The web's page: a titled card with a row per machine, hairlines between — or one line saying none is online. Also the preview body. */
@Composable
internal fun MachineListContent(
    machines: List<Machine>,
    onRename: suspend (machineId: String, draft: String) -> RenameOutcome,
    modelConfigStates: Map<String, String> = emptyMap(),
    onOpenModelConfig: (() -> Unit)? = null,
    /** How many of a machine's sessions are online (web `onlineOf`); the row's restart button takes that many. */
    onlineOf: (String) -> Int = { 0 },
    /** Asks about one machine's sessions (web `askRestart({ machineIds: [machine.id] })`); null hides the button. */
    onRestartMachine: ((String) -> Unit)? = null,
    /** Whether that button may be pressed now: false while a run (or a confirm) of this page's own is open. */
    restartEnabled: Boolean = true,
) {
    SettingsSection(title = stringResource(R.string.machines_your)) {
        if (machines.isEmpty()) {
            // web: `px-3 py-3 text-sm` in the hint color
            Text(
                text = stringResource(R.string.machines_empty),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.hapi.hint,
                modifier = Modifier.padding(12.dp),
            )
        } else {
            machines.forEachIndexed { index, machine ->
                if (index > 0) SettingsDivider()
                key(machine.id) {
                    MachineRow(
                        machine = machine,
                        onRename = onRename,
                        modelConfigState = modelConfigStates[machine.id],
                        onOpenModelConfig = onOpenModelConfig,
                        onlineCount = onlineOf(machine.id),
                        onRestart = onRestartMachine?.let { ask -> { ask(machine.id) } },
                        restartEnabled = restartEnabled,
                    )
                }
            }
        }
    }
}

/**
 * One machine row (web `MachineRow`): 12px of padding around at least 36px —
 * the name at 14/20 medium (tap it to rename) over the host and the platform
 * at 12px in the hint color, 2px below. While the name is edited it is the
 * web's input: an 8px-cornered box with a hairline that takes the link color
 * while it has the focus.
 *
 * The editor closes three ways, as the web's does: Done on the keyboard saves
 * (Enter there), losing the focus saves (the web's `onBlur`), and back or
 * Escape gives the name up without sending anything. A save the hub refuses
 * keeps the editor and says so 4px under the row. One request per save: the
 * field is disabled while the request is in flight, and disabling a focused
 * field is itself a blur — the guard in `save` is what keeps that to one.
 */
@Composable
internal fun MachineRow(
    machine: Machine,
    onRename: suspend (machineId: String, draft: String) -> RenameOutcome,
    /** The machine's model-config sync state (web `ModelConfigBadge`); null hides the badge. */
    modelConfigState: String? = null,
    /** Opens the model settings page from the badge; null leaves it inert (web navigates to `/settings/models`). */
    onOpenModelConfig: (() -> Unit)? = null,
    /** How many of this machine's sessions are online: what its restart button would take. */
    onlineCount: Int = 0,
    /** Asks about this machine's sessions; null hides the button (a non-owner has no such action). */
    onRestart: (() -> Unit)? = null,
    /** False while a run of the page's own is open: the button stays where it is, and waits. */
    restartEnabled: Boolean = true,
) {
    var editing by rememberSaveable(machine.id) { mutableStateOf(false) }
    var draft by rememberSaveable(machine.id) { mutableStateOf("") }
    var error by rememberSaveable(machine.id) { mutableStateOf(false) }
    var saving by remember(machine.id) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    fun startEditing() {
        draft = machine.metadata?.displayName ?: ""
        error = false
        editing = true
    }

    fun save() {
        // One request per save, however many ways it was asked for. The web twin
        // records the same thing with a ref (`savingRef`), and for the same two
        // reasons: the field is disabled under `saving`, and disabling a focused
        // field forces a blur — so a single Enter reaches `save` twice. The flag is
        // set here, before the coroutine starts, so the second call (in the same
        // frame, from that blur) already sees it; a guard inside the coroutine
        // would be too late.
        if (saving) return
        saving = true
        scope.launch {
            try {
                when (onRename(machine.id, draft)) {
                    RenameOutcome.Saved, RenameOutcome.Unchanged -> {
                        editing = false
                        error = false
                    }
                    // The hub refused: the editor stays, with what was typed and
                    // the reason under it, so the operator can try again.
                    RenameOutcome.Failed -> error = true
                }
            } finally {
                saving = false
            }
        }
    }

    /**
     * Losing the focus saves, as the web's `onBlur={save}` does: tapping away is
     * how a rename is committed on a page whose only buttons are somewhere else.
     *
     * Only while the editor is still open, though. Escape, back, and a save that
     * landed all close the editor, and closing it clears the focus too — that
     * last report arrives after `editing` is already false, so it is recognised
     * here and sends nothing. (Without the check, Escape would save the name it
     * was asked to give up: the editor's own departure would look like a blur.)
     */
    fun saveOnBlur() {
        if (editing) save()
    }

    fun cancelEditing() {
        // Close first, then let the field go: the blur that follows is the editor
        // leaving, and [saveOnBlur] must not mistake it for a save.
        editing = false
        error = false
    }

    // The web's Escape: while a name is being edited, back gives it up instead of leaving the page.
    BackHandler(enabled = editing) { cancelEditing() }

    val title = MachinesUi.title(machine)
    val renameLabel = stringResource(R.string.machines_rename, title)
    // The button names this machine: "Restart this machine's sessions" is the same label on every row, and a screen
    // reader listing them has nothing to tell one from another (WCAG 2.4.6 / 2.5.3; web `machineButtonFor`).
    val restartLabel = stringResource(R.string.restart_all_machine_button_for, title)
    Column(modifier = Modifier.fillMaxWidth().padding(12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(modifier = Modifier.weight(1f)) {
                if (editing) {
                    // The web's input at the page's small size (`SettingsTextField`'s
                    // compact height), the machines page's own field so the row can also
                    // answer a blur.
                    HapiTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        enabled = !saving,
                        placeholder = machine.metadata?.host ?: stringResource(R.string.machines_name_hint),
                        label = renameLabel,
                        tag = "machine-name-field",
                        onDone = ::save,
                        onEscape = ::cancelEditing,
                        onFocusLost = ::saveOnBlur,
                        modifier = Modifier.fillMaxWidth(),
                        maxLength = MACHINE_DISPLAY_NAME_MAX_LENGTH,
                        autoFocus = true,
                        size = HapiTextFieldSize.Compact,
                    )
                } else {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                        color = MaterialTheme.hapiTokens.fg,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(enabled = !saving, role = Role.Button, onClick = ::startEditing)
                            .semantics { contentDescription = renameLabel },
                    )
                }
                MachinesUi.subtitle(machine)?.let { subtitle ->
                    Text(
                        text = subtitle,
                        style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.5.sp),
                        color = MaterialTheme.hapi.hint,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(top = 2.dp),
                    )
                }
                // Web `ModelConfigBadge`: under the subtitle, one read-only line
                // of how far this machine is with the hub's model configuration.
                modelConfigState?.let { state ->
                    ModelConfigBadge(state = state, onOpen = onOpenModelConfig)
                }
            }
            // One machine's sessions only: the same dialog, asked about this machine (web `MachineRow`).
            if (onRestart != null && onlineCount > 0) {
                HapiButton(
                    // The visible label is the short one; the row's own name travels in the button's label.
                    label = stringResource(R.string.restart_all_machine_button),
                    onClick = onRestart,
                    enabled = !saving && restartEnabled,
                    variant = HapiButtonVariant.Outline,
                    size = HapiButtonSize.Small,
                    modifier = Modifier
                        .testTag("restart-machine-button")
                        .semantics { contentDescription = restartLabel },
                )
            }
        }
        if (editing && error) {
            // web: `mt-1 text-xs text-red-600 dark:text-red-400`
            val red = if (MaterialTheme.hapiTokens.isDark) HapiPalette.red400 else HapiPalette.red600
            Text(
                text = stringResource(R.string.machines_rename_error),
                style = MaterialTheme.typography.bodySmall,
                color = red,
                modifier = Modifier.padding(top = 4.dp).testTag("machine-rename-error"),
            )
        }
    }
}

/**
 * Web `stateLabel` (`agentModelConfigLabels.ts`): the machine's model-config
 * sync state in words, one pair per wire value. A state this version has no
 * words for returns null and the badge is not drawn (the web's type check
 * refuses to build until a value has words; hiding is this port's degrade).
 */
@StringRes
internal fun modelConfigStateLabel(state: String): Int? = when (state) {
    "inert" -> R.string.settings_models_state_inert
    "synced" -> R.string.settings_models_state_synced
    "drifted" -> R.string.settings_models_state_drifted
    "conflict" -> R.string.settings_models_state_conflict
    "error" -> R.string.settings_models_state_error
    "pending" -> R.string.settings_models_state_pending
    "offline" -> R.string.settings_models_state_offline
    "needs-upgrade" -> R.string.settings_models_state_needs_upgrade
    "unsupported" -> R.string.settings_models_state_unsupported
    else -> null
}

/**
 * Web `ModelConfigBadge`: read-only, `mt-0.5 truncate text-xs` in the hint
 * colour — "Model config: {state}" — leading to the page that manages it.
 * Without [onOpen] (a caller that cannot navigate) the line stays as
 * information, inert, the way the web's span would be.
 */
@Composable
private fun ModelConfigBadge(state: String, onOpen: (() -> Unit)?, modifier: Modifier = Modifier) {
    val label = modelConfigStateLabel(state) ?: return
    val words = stringResource(label)
    val text = stringResource(R.string.settings_models_badge, words)
    val action = if (onOpen != null) Modifier.clickable(role = Role.Button, onClick = onOpen) else Modifier
    Text(
        text = text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.hapi.hint,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
        modifier = modifier
            .padding(top = 2.dp)
            .fillMaxWidth()
            .then(action)
            .testTag("machine-model-config-badge"),
    )
}
