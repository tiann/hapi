package app.hapi.companion.feature.newsession

import app.hapi.companion.feature.directorybrowser.RemoteDirectoryBrowserController
import app.hapi.companion.feature.directorybrowser.RemoteDirectoryPath
import app.hapi.companion.feature.newsession.NewSessionLogic.buildSpawnRequest
import app.hapi.companion.feature.newsession.NewSessionLogic.launchPreferenceFrom
import app.hapi.companion.feature.newsession.NewSessionLogic.parentQuery
import app.hapi.companion.feature.newsession.NewSessionLogic.pushRecent
import app.hapi.companion.feature.newsession.NewSessionLogic.resolvePreferredLaunchSettings
import app.hapi.companion.feature.newsession.NewSessionLogic.usesNativePermissionSelect
import app.hapi.companion.feature.newsession.NewSessionLogic.usesSharedPermissionModeState
import app.hapi.companion.feature.newsession.NewSessionLogic.worktreeNameError
import app.hapi.data.api.ApiError
import app.hapi.data.store.MachineListStore
import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.CodexCollaborationMode
import app.hapi.protocol.catalog.CopilotAgentMode
import app.hapi.protocol.catalog.Flavors
import app.hapi.protocol.catalog.PermissionMode
import app.hapi.protocol.catalog.PermissionModes
import app.hapi.protocol.wire.CodexModelSummary
import app.hapi.protocol.wire.AgentAvailabilityEntry
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineDirectoryEntry
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.longOrNull
import app.hapi.protocol.wire.stringOrNull
import java.text.DateFormat
import java.util.Date
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

// ------------------------------------------------------------- UI models --

data class MachineOptionUi(
    val id: String,
    /** `displayName || host || id.take(8)` plus ` (platform)` and CLI version. */
    val label: String,
    /** e.g. `CPU 12% · Mem 45%`; null when the runner reports no health. */
    val healthLabel: String?,
)

/** Directory hint under the input (web `directoryStatusMessage` + tone). */
data class DirectoryStatusUi(val message: String, val isError: Boolean)

/**
 * User-facing strings the form ViewModel needs (B-M5a Strings seam): defaults
 * are the pre-i18n English (JVM tests construct without arguments; the MSG_*
 * companion constants they assert against alias these defaults); production
 * passes resource-resolved values from the Navigation holder.
 */
class NewSessionStrings(
    val worktreeMissing: String = NewSessionViewModel.MSG_WORKTREE_MISSING,
    val directoryMissing: String = NewSessionViewModel.MSG_DIRECTORY_MISSING,
    val directoryMissingConfirm: String = NewSessionViewModel.MSG_DIRECTORY_MISSING_CONFIRM,
    val createFailed: String = "Failed to create session",
    val codexModelsFailed: String = "Failed to load Codex models",
    /** `%1$s` = failure detail. */
    val modelsFailedDetail: String = "Failed to load models: %1\$s",
    val worktreeNameInvalid: String = "Name needs at least one letter or digit",
    val directoryOutsideWorkspaceRoots: String = "Directory must be inside one of this machine's workspace roots.",
    val directoryLookupFailed: String = "Failed to browse directories",
    val agentAvailabilityFailed: String = "Failed to check installed Agents",
    val runnerUpgradeRequired: String = "Upgrade and restart this machine's HAPI runner before creating sessions.",
    val noAvailableAgents: String = "No supported Agents are installed on this machine.",
    val selectedAgentUnavailable: String = "The selected Agent is not available on this machine.",
    /** Appended to the grok `Auto` option label as `Auto (<value>)` when gated. */
    val grokAutoUnavailable: String = "unavailable",
)

/** Which permission control the current flavor renders (web `PermissionField`). */
sealed interface PermissionUi {
    /**
     * Native permission-mode picker (claude, grok, codex-family —
     * [NewSessionLogic.usesNativePermissionSelect]).
     */
    data class NativeSelect(val options: List<OptionItem>) : PermissionUi

    /** HAPI YOLO toggle (agy/cursor) with the native mode it maps to. */
    data class YoloToggle(val nativeModeLabel: String?) : PermissionUi

    /** Pi: the agent manages its own permissions. */
    data object Managed : PermissionUi
}

/** Machine codex-models catalog state (web `useCodexModels`). */
sealed interface CodexModelsUi {
    data object Hidden : CodexModelsUi
    data object Loading : CodexModelsUi
    data class Loaded(val models: List<CodexModelSummary>) : CodexModelsUi

    /** Runner has no machine RPC (`rpc_target_missing`) — hide the picker. */
    data object Unsupported : CodexModelsUi
    data class Failed(val message: String) : CodexModelsUi
}

sealed interface AgentAvailabilityUi {
    data object Loading : AgentAvailabilityUi
    data class Loaded(val agents: List<AgentAvailabilityEntry>) : AgentAvailabilityUi
    data class Failed(val message: String, val upgradeRequired: Boolean = false) : AgentAvailabilityUi
}

data class NewSessionUiState(
    val form: NewSessionForm,
    val machines: List<MachineOptionUi>,
    val machinesLoading: Boolean,
    /** `runnerState.lastSpawnError` of the selected machine, formatted. */
    val runnerSpawnError: String?,
    val suggestions: List<String>,
    val recentPaths: List<String>,
    val directoryStatus: DirectoryStatusUi?,
    /** Creatable flavors (value = flavor id, label from the catalog). */
    val agents: List<OptionItem>,
    val agentAvailabilityLoading: Boolean,
    val agentAvailabilityError: String?,
    /** Null hides the model picker (v1: only claude + supported codex). */
    val modelOptions: List<OptionItem>?,
    val modelsLoading: Boolean,
    val modelsError: String?,
    /** Claude launch-effort options; null hides the field. */
    val effortOptions: List<OptionItem>?,
    /** Codex reasoning-effort options; null hides the field. */
    val reasoningEffortOptions: List<OptionItem>?,
    val permission: PermissionUi,
    /** Grok create-form gate: `true` renders the Auto-unavailable hint (web `PermissionField`). */
    val grokAutoUnavailable: Boolean,
    val showCollaborationMode: Boolean,
    val collaborationModeOptions: List<OptionItem>,
    val showFastMode: Boolean,
    val showCopilotAgentMode: Boolean,
    val copilotAgentModeOptions: List<OptionItem>,
    val worktreeNameError: String?,
    val isSpawning: Boolean,
    val spawnError: String?,
    val canCreate: Boolean,
    /** Armed after the first Create tap on a missing simple directory. */
    val confirmCreateDirectory: Boolean,
    /** Codex-history inline section (slice A); renders only for agent codex. */
    val codexImport: CodexImportSectionUi = CodexImportSectionUi(),
    /** Pi-history inline section (slice C); renders only for agent pi. */
    val piImport: PiImportSectionUi = PiImportSectionUi(),
    /**
     * Web `showPiLaunchConfig` (`agent !== 'pi' || !selectedPiImportSession`):
     * launch-only model/effort controls hide while a Pi history is selected —
     * the import reopens the native session as-is and they would silently not
     * apply. Android's pi pickers are still TODO in this lineage, so today
     * this flag only anticipates them (it is exposed for parity + tests).
     */
    val showPiLaunchConfig: Boolean = true,
    /** Web `isFormDisabled`: spawning or any codex/pi-import activity locks the form. */
    val formLocked: Boolean = false,
)

/** What the codex-history inline section renders (web `CodexImportActions`). */
data class CodexImportSectionUi(
    /** Selected session's title; null shows the description instead. */
    val selectedTitle: String? = null,
    val loading: Boolean = false,
    /** Load error, or the bulk-import failure retained after a sheet dismissal. */
    val error: String? = null,
    /** Bulk import or import-at-create in flight. */
    val busy: Boolean = false,
    /**
     * Duplicate detection failed after an otherwise successful bulk import
     * (web toasts `duplicates.detect.failed.*`; inline here — divergence).
     */
    val duplicateDetectError: String? = null,
    /**
     * A failed duplicate merge whose confirm was dismissed — the error must
     * not vanish with the dialog (web toasts it outside the dialog; the
     * #2149 retention shape). Null while the confirm is open: the dialog
     * owns the error then, this slot only carries the retained copy.
     */
    val duplicateMergeError: String? = null,
)

/** What the pi-history inline section renders (web `PiImportActions`). */
data class PiImportSectionUi(
    /** Selected session's title; null shows the description instead. */
    val selectedTitle: String? = null,
    val loading: Boolean = false,
    val error: String? = null,
    /** Bulk import or import-at-create in flight. */
    val busy: Boolean = false,
)

/**
 * New-session state machine (B-M3d): machine → directory → agent/options →
 * spawn. Plain constructor over fake-able seams ([NewSessionGateway],
 * [MachineListStore], [NewSessionPrefs]) so JVM tests drive the whole flow.
 * Web reference: `web/src/components/NewSession/index.tsx`.
 *
 * v1 notes (deliberate cuts, mirrored in the option matrix):
 * - model pickers: claude (static presets) + codex (machine catalog; hidden
 *   when the runner lacks the RPC). agy/opencode/grok/copilot/cursor/pi model
 *   discovery is TODO — spawn omits `model` so the agent default applies.
 * - effort: claude static levels; codex reasoning effort from the catalog.
 *   grok/pi effort ships with their model discovery.
 * - grok's `auto` availability IS probed (directory-scoped grok-models,
 *   `autoPermissionModeSupported`); the rest of that response (model/effort
 *   catalogs) stays deferred with model discovery.
 * - `startingMode` stays unset → the runner spawns `'remote'` (pty deferred).
 */
class NewSessionViewModel(
    private val gateway: NewSessionGateway,
    private val machineStore: MachineListStore,
    private val prefs: NewSessionPrefs,
    private val scope: CoroutineScope,
    initialMachineId: String? = null,
    private val debounceMs: Long = 250L,
    private val strings: NewSessionStrings = NewSessionStrings(),
    private val codexImportStore: CodexImportedSessionsStore = MemoryCodexImportedSessionsStore(),
    private val codexStrings: CodexImportStrings = CodexImportStrings(),
    private val piStrings: PiImportStrings = PiImportStrings(),
) {
    private val form = MutableStateFlow(NewSessionForm())
    private val prefsData = MutableStateFlow(NewSessionPrefsData())
    private val codexModels = MutableStateFlow<CodexModelsUi>(CodexModelsUi.Hidden)
    private val agentAvailability = MutableStateFlow<AgentAvailabilityUi>(AgentAvailabilityUi.Loading)
    /** Grok Auto gate: `null` = unknown/loading (never disables), `false` = unsupported. */
    private val grokAutoSupport = MutableStateFlow<Boolean?>(null)
    private val suggestions = MutableStateFlow<List<String>>(emptyList())
    private val pathExistence = MutableStateFlow<Map<String, Boolean>>(emptyMap())
    private val outsideWorkspaceRoots = MutableStateFlow<Set<String>>(emptySet())
    private val directoryLookupError = MutableStateFlow<String?>(null)
    private val isSpawning = MutableStateFlow(false)
    private val spawnError = MutableStateFlow<String?>(null)
    private val confirmCreateDirectory = MutableStateFlow(false)
    private val machinesRefreshSettled = MutableStateFlow(false)

    private val _spawned = MutableSharedFlow<String>(extraBufferCapacity = 1)

    /** Emits the new session id once — navigate-replace to `chat/{id}`. */
    val spawned: SharedFlow<String> = _spawned.asSharedFlow()
    val directoryBrowser = RemoteDirectoryBrowserController(
        scope = scope,
        listDirectory = gateway::listDirectory,
        fallbackError = strings.directoryLookupFailed,
    )

    /**
     * Codex session-import controller (slices A+B). Selecting a session inline
     * adopts its cwd through the form's own [pickPath], like the other
     * "choose a path" entries (web `handleSelectCodexSession` →
     * `setDirectory(session.cwd.trim())`): a pick, not typing, so the
     * autocomplete dropdown stays closed. Web gets the same result by only
     * offering suggestions while the directory input is focused — the
     * sheet's pick never focuses it. A confirmed duplicate merge navigates
     * through [spawned] like a created session would (web
     * `props.onSuccess(redirectSessionId)`).
     */
    val codexImport = CodexImportController(
        scope = scope,
        gateway = gateway,
        store = codexImportStore,
        strings = codexStrings,
        applyDirectory = ::pickPath,
        navigateToSession = { sessionId -> _spawned.tryEmit(sessionId) },
    )

    /**
     * Pi session-import controller (slice C). Selecting a session inline
     * adopts its cwd through the form's own [pickPath] — a pick, not typing,
     * so the autocomplete dropdown stays closed, exactly like the codex pick
     * above (web `handleSelectPiImportSession` → `setDirectory(session.cwd.trim())`;
     * web only offers suggestions while the directory input is focused).
     * The web session-list refresh after a bulk import stays a no-op here —
     * this screen does not own the session list (declared divergence, see
     * [PiImportController]).
     */
    val piImport = PiImportController(
        scope = scope,
        gateway = gateway,
        strings = piStrings,
        applyDirectory = ::pickPath,
    )

    private var directoryJob: Job? = null
    private var codexJob: Job? = null
    private var availabilityJob: Job? = null
    private var defaultDirectoryJob: Job? = null
    private var grokAutoJob: Job? = null
    private var codexFetchedForMachine: String? = null

    /** `(machineId, cwd)` already probed — a failed probe never retries (web `retry: false`). */
    private var grokAutoProbedFor: Pair<String, String>? = null
    private var suppressSuggestions = false
    private var spawnInFlight = false
    private var directoryRequestVersion = 0L

    /**
     * A restored draft outranks the remembered launch defaults until the
     * user switches agent or machine (web `preserveRestoredDraftRef`).
     */
    private var draftRestored = false

    /** Parent-listing cache: retyping within the same parent re-filters locally. */
    private var cachedListing: Pair<Pair<String, String>, List<MachineDirectoryEntry>>? = null

    init {
        scope.launch {
            prefsData.value = runCatching { prefs.readPrefs() }.getOrDefault(NewSessionPrefsData())
            val draft = runCatching { prefs.readDraft() }.getOrNull()?.let(NewSessionLogic::sanitizeDraft)
            var initial = draft ?: NewSessionForm()
            draftRestored = draft != null
            if (initialMachineId != null) {
                if (draft?.machineId != null && draft.machineId != initialMachineId) {
                    // Draft belongs to another machine (web `newSessionDraftMatchesMachine`).
                    initial = NewSessionForm(machineId = initialMachineId)
                    draftRestored = false
                    runCatching { prefs.clearDraft() }
                } else {
                    initial = initial.copy(machineId = initialMachineId)
                }
            }
            form.value = initial
            if (!draftRestored) applyPreferredLaunchSettings(initial.machineId, initial.agent)
            refreshAgentAvailability()
            refreshCodexModelsIfNeeded()
            // A restored directory should probe existence but not pop the
            // autocomplete dropdown — suggestions belong to typing.
            suppressSuggestions = true
            scheduleDirectoryWork()

            // Draft persistence: every later edit lands in DataStore so
            // backing out never loses input (web `newSessionFormDraft.ts`).
            launch {
                form.drop(1).collectLatest { current ->
                    runCatching { prefs.writeDraft(current) }
                }
            }

            // Machine preselect once the (snapshot or fetched) roster is in:
            // keep a still-online selection; otherwise last-used, else first.
            launch {
                machineStore.machines.collect { machines ->
                    if (machines.isEmpty()) return@collect
                    val current = form.value.machineId
                    if (current != null && machines.any { it.id == current }) {
                        if (form.value.directory.isBlank()) initializeMachineDirectory(current)
                        return@collect
                    }
                    val lastUsed = prefsData.value.lastMachineId
                    val target = machines.firstOrNull { it.id == lastUsed } ?: machines.first()
                    applyMachineSelection(target.id, resetDirectory = form.value.directory.isBlank())
                }
            }
        }
        scope.launch {
            try {
                machineStore.refresh()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Snapshot (if any) keeps serving; the picker shows what it has.
            } finally {
                machinesRefreshSettled.value = true
            }
        }
    }

    // -------------------------------------------------------------- state --

    val uiState: StateFlow<NewSessionUiState> = combine(
        form,
        machineStore.machines,
        combine(codexModels, agentAvailability, grokAutoSupport) { codex, availability, grokAuto ->
            CatalogState(codex, availability, grokAuto)
        },
        combine(suggestions, pathExistence, prefsData, outsideWorkspaceRoots, directoryLookupError) {
                s, exists, stored, outside, lookupError ->
            DirectoryData(s, exists, stored, outside, lookupError)
        },
        combine(
            isSpawning,
            spawnError,
            confirmCreateDirectory,
            machinesRefreshSettled,
            // Pair wrap: the outer combine stays within the 5-flow overload.
            combine(codexImport.state, piImport.state) { codexImportState, piImportState ->
                codexImportState to piImportState
            },
        ) { spawning, error, confirmed, settled, imports ->
            SpawnFlags(spawning, error, confirmed, settled, imports.first, imports.second)
        },
    ) { currentForm, machines, catalogs, directoryData, flags ->
        buildUiState(currentForm, machines, catalogs, directoryData, flags)
    }.stateIn(
        scope = scope,
        started = SharingStarted.Eagerly,
        initialValue = buildUiState(
            form.value,
            machineStore.machines.value,
            CatalogState(codexModels.value, agentAvailability.value, grokAutoSupport.value),
            DirectoryData(emptyList(), emptyMap(), prefsData.value, emptySet(), null),
            SpawnFlags(
                isSpawning = false,
                spawnError = null,
                confirmed = false,
                machinesSettled = false,
                codexImport = codexImport.state.value,
                piImport = piImport.state.value,
            ),
        ),
    )

    private data class SpawnFlags(
        val isSpawning: Boolean,
        val spawnError: String?,
        val confirmed: Boolean,
        val machinesSettled: Boolean,
        val codexImport: CodexImportUiState,
        val piImport: PiImportUiState,
    )

    private data class CatalogState(
        val codex: CodexModelsUi,
        val availability: AgentAvailabilityUi,
        val grokAutoSupported: Boolean?,
    )

    private data class DirectoryData(
        val suggestions: List<String>,
        val exists: Map<String, Boolean>,
        val stored: NewSessionPrefsData,
        val outsideWorkspaceRoots: Set<String>,
        val lookupError: String?,
    )

    // ------------------------------------------------------------ actions --

    fun setMachine(machineId: String) {
        if (machineId == form.value.machineId) return
        draftRestored = false
        applyMachineSelection(machineId, resetDirectory = true)
    }

    fun setDirectory(value: String) {
        suppressSuggestions = false
        confirmCreateDirectory.value = false
        clearGrokAutoSupport()
        form.update { it.copy(directory = value) }
        scheduleDirectoryWork()
    }

    fun pickSuggestion(path: String) = pickPath(path)

    fun pickRecentPath(path: String) = pickPath(path)

    fun openDirectoryBrowser() {
        val machine = machineStore.machines.value.firstOrNull { it.id == form.value.machineId } ?: return
        directoryBrowser.open(
            machineId = machine.id,
            roots = RemoteDirectoryPath.browseRoots(machine),
            initialPath = form.value.trimmedDirectory,
        )
    }

    fun selectBrowsedDirectory(path: String) {
        if (path.isNotBlank()) pickPath(path)
        directoryBrowser.close()
    }

    fun setAgent(agent: String) {
        if (agent == form.value.agent) return
        // Web parity: switching agents resets every agent-dependent field
        // (yolo is a cross-flavor preference and survives), then the
        // remembered launch defaults for the new (machine, agent) dimension
        // prefill the reset fields.
        draftRestored = false
        form.update {
            it.copy(
                agent = agent,
                model = "auto",
                effort = "auto",
                modelReasoningEffort = "default",
                permissionMode = "default",
                serviceTier = "standard",
                collaborationMode = "default",
                copilotAgentMode = "interactive",
            )
        }
        applyPreferredLaunchSettings(form.value.machineId, agent)
        // Codex import state exists only for the codex flavor (web effect on
        // `agent !== 'codex'`); the pi twin clears on any agent switch away
        // from pi (declared divergence — web only bumps its generation).
        if (agent != "codex") codexImport.resetForAgentChange()
        if (agent != "pi") piImport.resetForAgentChange()
        refreshCodexModelsIfNeeded()
        refreshGrokAutoSupportIfNeeded()
    }

    fun setModel(model: String) {
        form.update { current ->
            val next = current.copy(model = model)
            if (current.agent == "codex") reconcileCodexSelections(next) else next
        }
    }

    fun setEffort(effort: String) = form.update { it.copy(effort = effort) }

    fun setModelReasoningEffort(value: String) = form.update { it.copy(modelReasoningEffort = value) }

    fun setPermissionMode(mode: String) = form.update { it.copy(permissionMode = mode) }

    fun setYolo(enabled: Boolean) = form.update { it.copy(yolo = enabled) }

    fun setSessionType(sessionType: String) {
        confirmCreateDirectory.value = false
        form.update { it.copy(sessionType = sessionType) }
    }

    fun setWorktreeName(name: String) = form.update { it.copy(worktreeName = name) }

    fun setServiceTier(tier: String) = form.update { it.copy(serviceTier = tier) }

    fun setCollaborationMode(mode: String) = form.update { it.copy(collaborationMode = mode) }

    fun setCopilotAgentMode(mode: String) = form.update { it.copy(copilotAgentMode = mode) }

    fun retryCodexModels() {
        codexFetchedForMachine = null
        refreshCodexModelsIfNeeded()
    }

    fun retryAgentAvailability() = refreshAgentAvailability(force = true)

    /**
     * The inline section's Choose-history button (web `onChooseHistory`):
     * open the dialog and load sessions for the current form context. Web's
     * loader no-ops unless agent is codex and a machine is selected.
     */
    fun openCodexImportDialog() {
        val current = form.value
        val machineId = current.machineId ?: return
        if (current.agent != "codex") return
        codexImport.openDialog(current.trimmedDirectory, machineId)
    }

    /** The inline section's Clear button (web `onClear`). */
    fun clearCodexImportSelection() {
        codexImport.clearInlineSelection()
    }

    /**
     * Confirm inside the duplicate-merge dialog (web
     * `handleMergeDuplicateSessions`); a successful merge navigates through
     * [spawned] with the redirect session id.
     */
    fun mergeDuplicateCodexSessions() {
        codexImport.mergeDuplicates()
    }

    /** Dismiss the duplicate-merge confirm dialog (web `closeDuplicateMergeDialog`). */
    fun closeDuplicateMergeDialog() {
        codexImport.closeDuplicateMergeDialog()
    }

    /**
     * The pi inline section's Choose-history button (web `onChooseHistory`):
     * open the dialog and scan for the current form context. Web's loader
     * no-ops unless agent is pi and a machine is selected.
     */
    fun openPiImportDialog() {
        val current = form.value
        val machineId = current.machineId ?: return
        if (current.agent != "pi") return
        piImport.openDialog(current.trimmedDirectory, machineId)
    }

    /** The pi inline section's Clear button (web `onClear`). */
    fun clearPiImportSelection() {
        piImport.clearInlineSelection()
    }

    /**
     * Spawn. Directory existence is re-checked server-side first (web
     * `handleCreate`): a missing worktree base is an error; a missing simple
     * directory arms a second-tap confirmation, after which the hub creates
     * it. Success emits [spawned]; failure lands in the inline error.
     */
    fun create() {
        val current = form.value
        val machineId = current.machineId ?: return
        if (current.trimmedDirectory.isEmpty() || spawnInFlight) return
        if (worktreeNameBlocks(current)) return
        when (val availability = agentAvailability.value) {
            AgentAvailabilityUi.Loading -> return
            is AgentAvailabilityUi.Failed -> {
                spawnError.value = availability.message
                return
            }
            is AgentAvailabilityUi.Loaded -> {
                if (availability.agents.none {
                    it.agent == current.agent && it.available
                }) {
                    spawnError.value = strings.selectedAgentUnavailable
                    return
                }
            }
        }
        spawnInFlight = true
        isSpawning.value = true
        spawnError.value = null
        scope.launch {
            try {
                val directory = current.trimmedDirectory
                val pathResult = gateway.pathsExist(machineId, listOf(directory))
                val exists = pathResult.exists[directory]
                outsideWorkspaceRoots.update { currentOutside ->
                    (currentOutside - directory) + pathResult.outsideWorkspaceRoots.orEmpty()
                }
                if (exists != null) {
                    pathExistence.update { it + (directory to exists) }
                }
                if (directory in pathResult.outsideWorkspaceRoots.orEmpty()) {
                    spawnError.value = strings.directoryOutsideWorkspaceRoots
                    return@launch
                }
                if (current.sessionType == SESSION_TYPE_WORKTREE && exists == false) {
                    spawnError.value = strings.worktreeMissing
                    return@launch
                }
                if (current.sessionType == SESSION_TYPE_SIMPLE && exists == false && !confirmCreateDirectory.value) {
                    confirmCreateDirectory.value = true
                    return@launch
                }

                // Codex import-at-create (web `handleCreate` codex-import
                // branch): runs after the directory gates, before a spawn.
                // The whole sync → resume chain replaces the spawn call; the
                // resumed id is what navigation opens.
                if (current.agent == "codex") {
                    val selected = codexImport.state.value.selectedSession
                    if (selected != null) {
                        val importRequest = CodexImportLogic.buildSingleImportRequest(
                            form = current,
                            selected = selected,
                            formMachineId = machineId,
                            importMachineId = codexImport.state.value.machineId,
                            codexFastTierVisible = codexFastTierVisible(current),
                        )
                        when (val result = codexImport.importAtCreate(importRequest, current.permissionMode)) {
                            is CodexImportAtCreateResult.Imported -> {
                                persistOnSuccess(machineId, directory, current)
                                _spawned.tryEmit(result.resumedSessionId)
                            }
                            is CodexImportAtCreateResult.Failed ->
                                spawnError.value = result.rawError
                        }
                        return@launch
                    }
                }

                // Pi import-at-create (web `handleCreate` pi branch): runs
                // after the directory gates, before a spawn. The whole
                // import → reopen chain replaces the spawn call; the reopened
                // id is what navigation opens.
                if (current.agent == "pi") {
                    val selected = piImport.state.value.selectedSession
                    if (selected != null) {
                        val importRequest = PiImportLogic.buildSingleImportRequest(
                            form = current,
                            selected = selected,
                            formMachineId = machineId,
                            importMachineId = piImport.state.value.machineId,
                        )
                        when (val result = piImport.importAtCreate(importRequest)) {
                            is PiImportAtCreateResult.Imported -> {
                                persistOnSuccess(machineId, directory, current)
                                _spawned.tryEmit(result.sessionId)
                            }
                            is PiImportAtCreateResult.Failed ->
                                spawnError.value = result.rawError
                        }
                        return@launch
                    }
                }

                val request = buildSpawnRequest(current, codexFastTierVisible(current))
                val result = gateway.spawn(machineId, request)
                if (result.type == "success" && result.sessionId != null) {
                    persistOnSuccess(machineId, directory, current)
                    _spawned.tryEmit(result.sessionId!!)
                } else {
                    spawnError.value = when (result.code) {
                        "runner_upgrade_required" -> strings.runnerUpgradeRequired
                        "agent_unavailable" -> strings.selectedAgentUnavailable
                        "outside_workspace_roots" -> strings.directoryOutsideWorkspaceRoots
                        else -> result.message ?: strings.createFailed
                    }
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: ApiError) {
                spawnError.value = when (error.code) {
                    "runner_upgrade_required" -> strings.runnerUpgradeRequired
                    "agent_unavailable" -> strings.selectedAgentUnavailable
                    "outside_workspace_roots" -> strings.directoryOutsideWorkspaceRoots
                    else -> error.message ?: strings.createFailed
                }
            } catch (error: Exception) {
                spawnError.value = error.message ?: strings.createFailed
            } finally {
                spawnInFlight = false
                isSpawning.value = false
            }
        }
    }

    // ---------------------------------------------------------- internals --

    private fun pickPath(path: String) {
        suppressSuggestions = true
        confirmCreateDirectory.value = false
        suggestions.value = emptyList()
        clearGrokAutoSupport()
        form.update { it.copy(directory = path) }
        scheduleDirectoryWork()
    }

    private fun recentPathsFor(machineId: String?): List<String> =
        machineId?.let { prefsData.value.recentPaths[it] }.orEmpty()

    /**
     * Launch-preference restore (web restore effect on agent/machineId
     * change): refills the agent-dependent defaults from the remembered
     * `(machine, agent)` entry — or the sentinels when nothing is stored.
     * The codex model/effort are validated again once the live catalog
     * settles ([reconcileCodexSelections]); grok keeps its form field out of
     * the remembered settings entirely.
     */
    private fun applyPreferredLaunchSettings(machineId: String?, agent: String) {
        if (machineId == null) return
        val resolved = resolvePreferredLaunchSettings(
            agent,
            prefsData.value.launchSettings[machineId]?.get(agent),
        )
        form.update { current ->
            current.copy(
                model = resolved.model,
                effort = resolved.effort,
                modelReasoningEffort = resolved.modelReasoningEffort,
                permissionMode = if (usesSharedPermissionModeState(agent)) {
                    resolved.permissionMode ?: "default"
                } else {
                    current.permissionMode
                },
            )
        }
    }

    private fun resolveDefaultDirectory(machineId: String, fallback: String) {
        defaultDirectoryJob?.cancel()
        val recent = recentPathsFor(machineId)
        if (recent.isEmpty()) return
        defaultDirectoryJob = scope.launch {
            val result = try {
                gateway.pathsExist(machineId, recent)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                return@launch
            }
            val outside = result.outsideWorkspaceRoots.orEmpty().toSet()
            val valid = recent.firstOrNull { result.exists[it] == true && it !in outside } ?: return@launch
            if (form.value.machineId == machineId && form.value.directory == fallback) {
                suppressSuggestions = true
                form.update { it.copy(directory = valid) }
                scheduleDirectoryWork()
            }
        }
    }

    private fun applyMachineSelection(machineId: String, resetDirectory: Boolean) {
        directoryBrowser.close()
        // The listing machine is gone — drop sessions/selection (web
        // `handleMachineChange` codex + pi blocks).
        codexImport.resetForContextChange()
        piImport.resetForContextChange()
        pathExistence.value = emptyMap()
        outsideWorkspaceRoots.value = emptySet()
        directoryLookupError.value = null
        suggestions.value = emptyList()
        cachedListing = null
        confirmCreateDirectory.value = false
        clearGrokAutoSupport()
        // The seeded recent path is a pick, not typing — no dropdown.
        suppressSuggestions = true
        form.update { current ->
            current.copy(
                machineId = machineId,
                model = "auto",
            )
        }
        // Remembered launch defaults follow the machine dimension too (web
        // restore effect re-runs on machineId change) — unless a restored
        // draft still owns the form.
        if (!draftRestored) applyPreferredLaunchSettings(machineId, form.value.agent)
        refreshAgentAvailability(force = true)
        refreshCodexModelsIfNeeded()
        if (resetDirectory) initializeMachineDirectory(machineId) else scheduleDirectoryWork()
    }

    /** Roster updates may seed a directory without replacing current launch choices. */
    private fun initializeMachineDirectory(machineId: String) {
        val machine = machineStore.machines.value.firstOrNull { it.id == machineId }
        val fallback = machine?.let(RemoteDirectoryPath::browseRoots)?.firstOrNull().orEmpty()
        suppressSuggestions = true
        form.update { it.copy(directory = fallback) }
        resolveDefaultDirectory(machineId, fallback)
        scheduleDirectoryWork()
    }

    /** Debounced directory work: parent listing for autocomplete + exists probe. */
    private fun scheduleDirectoryWork() {
        directoryJob?.cancel()
        val requestVersion = ++directoryRequestVersion
        val machineId = form.value.machineId
        if (machineId == null) {
            suggestions.value = emptyList()
            return
        }
        directoryJob = scope.launch {
            delay(debounceMs)
            if (directoryRequestVersion != requestVersion || form.value.machineId != machineId) return@launch
            val text = form.value.directory
            val trimmed = text.trim()

            val query = if (suppressSuggestions) null else parentQuery(text)
            if (query == null) {
                suggestions.value = emptyList()
                directoryLookupError.value = null
            } else {
                val cacheKey = machineId to query.parent
                val cached = cachedListing?.takeIf { it.first == cacheKey }?.second
                val response = if (cached == null) try {
                    gateway.listDirectory(machineId, query.parent)
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    if (directoryRequestVersion == requestVersion && form.value.machineId == machineId) {
                        directoryLookupError.value = error.message ?: strings.directoryLookupFailed
                    }
                    null
                } else {
                    null
                }
                if (directoryRequestVersion != requestVersion || form.value.machineId != machineId) return@launch
                val entries = when {
                    cached != null -> cached
                    response?.success == true -> response.entries.orEmpty().also {
                        cachedListing = cacheKey to it
                        directoryLookupError.value = null
                    }
                    response != null -> emptyList<MachineDirectoryEntry>().also {
                        directoryLookupError.value = response.error ?: strings.directoryLookupFailed
                    }
                    else -> emptyList()
                }
                // Never suggest the path already typed verbatim.
                suggestions.value = NewSessionLogic.buildSuggestions(query, entries)
                    .filter { it != trimmed }
            }

            if (trimmed.isNotEmpty()) {
                val result = try {
                    gateway.pathsExist(machineId, listOf(trimmed))
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (_: Exception) {
                    null
                }
                if (result != null && directoryRequestVersion == requestVersion && form.value.machineId == machineId) {
                    pathExistence.update { it + result.exists }
                    outsideWorkspaceRoots.update { currentOutside ->
                        (currentOutside - trimmed) + result.outsideWorkspaceRoots.orEmpty()
                    }
                    // Grok Auto gate rides the positive-existence probe (web
                    // `shouldEnableGrokModelDiscovery`): unknown cwd → back to
                    // unknown capability, existing cwd → probe once.
                    if (result.exists[trimmed] == true) {
                        refreshGrokAutoSupportIfNeeded()
                    } else {
                        clearGrokAutoSupport()
                    }
                }
            }
        }
    }

    private fun refreshAgentAvailability(force: Boolean = false) {
        val machineId = form.value.machineId
        if (machineId == null) {
            availabilityJob?.cancel()
            agentAvailability.value = AgentAvailabilityUi.Loading
            return
        }
        if (!force && availabilityJob?.isActive == true) return
        availabilityJob?.cancel()
        agentAvailability.value = AgentAvailabilityUi.Loading
        availabilityJob = scope.launch {
            val state = try {
                AgentAvailabilityUi.Loaded(gateway.agentAvailability(machineId).agents)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: ApiError) {
                if (error.code == "runner_upgrade_required") {
                    AgentAvailabilityUi.Failed(strings.runnerUpgradeRequired, upgradeRequired = true)
                } else {
                    AgentAvailabilityUi.Failed(error.message ?: strings.agentAvailabilityFailed)
                }
            } catch (error: Exception) {
                AgentAvailabilityUi.Failed(error.message ?: strings.agentAvailabilityFailed)
            }
            if (form.value.machineId != machineId) return@launch
            agentAvailability.value = state
            val available = (state as? AgentAvailabilityUi.Loaded)
                ?.agents
                ?.filter { it.available && AgentFlavor.CREATABLE.any { flavor -> flavor.id == it.agent } }
                ?.map { it.agent }
                .orEmpty()
            if (available.isNotEmpty() && form.value.agent !in available) {
                setAgent(available.first())
            }
        }
    }

    private fun refreshCodexModelsIfNeeded() {
        val current = form.value
        if (current.agent != "codex") {
            codexJob?.cancel()
            codexFetchedForMachine = null
            codexModels.value = CodexModelsUi.Hidden
            return
        }
        val machineId = current.machineId
        if (machineId == null) {
            codexModels.value = CodexModelsUi.Hidden
            return
        }
        if (codexFetchedForMachine == machineId && codexModels.value !is CodexModelsUi.Hidden) return
        codexFetchedForMachine = machineId
        codexJob?.cancel()
        codexModels.value = CodexModelsUi.Loading
        codexJob = scope.launch {
            val state = try {
                val response = gateway.codexModels(machineId)
                if (response.success) {
                    CodexModelsUi.Loaded(response.models.orEmpty())
                } else {
                    CodexModelsUi.Failed(response.error ?: strings.codexModelsFailed)
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: ApiError) {
                if (error.code == "rpc_target_missing") {
                    CodexModelsUi.Unsupported
                } else {
                    CodexModelsUi.Failed(error.message ?: strings.codexModelsFailed)
                }
            } catch (error: Exception) {
                CodexModelsUi.Failed(error.message ?: strings.codexModelsFailed)
            }
            codexModels.value = state
            if (state is CodexModelsUi.Loaded) {
                // Reconcile restored selections with the live catalog (web
                // validation effects): unknown model → auto; unsupported
                // effort → default; no fast tier → standard.
                form.update { reconcileCodexSelections(it) }
            }
        }
    }

    /**
     * Grok Auto-mode capability probe (web `useGrokModelsForCwd` +
     * `shouldEnableGrokModelDiscovery`): fires only for the grok agent with a
     * machine selected and a directory that exists. `null` (unknown) or `true`
     * never disables; a literal `false` gates the option and resets an `auto`
     * selection back to `default` (web `NewSession` reset effect).
     */
    private fun refreshGrokAutoSupportIfNeeded() {
        val current = form.value
        if (current.agent != "grok") return
        val machineId = current.machineId ?: return
        val cwd = current.trimmedDirectory
        if (cwd.isEmpty()) return
        if (pathExistence.value[cwd] != true) return
        val target = machineId to cwd
        if (grokAutoProbedFor == target) return
        grokAutoProbedFor = target
        grokAutoJob?.cancel()
        grokAutoJob = scope.launch {
            val supported = try {
                val response = gateway.grokModels(machineId, cwd)
                if (response.success) response.autoPermissionModeSupported else null
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                null
            }
            if (form.value.machineId != machineId) return@launch
            grokAutoSupport.value = supported
            if (supported == false) {
                form.update { formValue ->
                    if (formValue.agent == "grok" && formValue.permissionMode == "auto") {
                        formValue.copy(permissionMode = "default")
                    } else {
                        formValue
                    }
                }
            }
        }
    }

    /** Back to unknown capability — new cwd/machine, or the cwd stopped existing. */
    private fun clearGrokAutoSupport() {
        grokAutoJob?.cancel()
        grokAutoProbedFor = null
        grokAutoSupport.value = null
    }

    private fun reconcileCodexSelections(current: NewSessionForm): NewSessionForm {
        val loaded = codexModels.value as? CodexModelsUi.Loaded ?: return current
        var next = current
        if (next.model != "auto" && loaded.models.none { it.id == next.model }) {
            next = next.copy(model = "auto")
        }
        val supported = NewSessionLogic.codexReasoningEfforts(loaded.models, next.model)
        if (next.modelReasoningEffort != "default" && supported != null && next.modelReasoningEffort !in supported) {
            next = next.copy(modelReasoningEffort = "default")
        }
        if (!NewSessionLogic.codexModelAdvertisesFastTier(next.model, loaded.models) && next.serviceTier != "standard") {
            next = next.copy(serviceTier = "standard")
        }
        return next
    }

    private fun codexFastTierVisible(current: NewSessionForm): Boolean {
        if (current.agent != "codex") return false
        val loaded = codexModels.value as? CodexModelsUi.Loaded ?: return false
        return NewSessionLogic.codexModelAdvertisesFastTier(current.model, loaded.models)
    }

    private fun worktreeNameBlocks(current: NewSessionForm): Boolean =
        current.sessionType == SESSION_TYPE_WORKTREE && worktreeNameError(current.worktreeName) != null

    private suspend fun persistOnSuccess(machineId: String, directory: String, created: NewSessionForm) {
        val updated = prefsData.value.let { stored ->
            stored.copy(
                lastMachineId = machineId,
                recentPaths = stored.recentPaths + (machineId to pushRecent(stored.recentPaths[machineId].orEmpty(), directory)),
                // Remember this (machine, agent) dimension's launch defaults
                // for the next prefill (web `savePreferredLaunchSettings` on
                // every create-success path).
                launchSettings = stored.launchSettings + (
                    machineId to ((stored.launchSettings[machineId] ?: emptyMap()) +
                        (created.agent to launchPreferenceFrom(created)))
                    ),
            )
        }
        prefsData.value = updated
        runCatching { prefs.writePrefs(updated) }
        runCatching { prefs.clearDraft() }
    }

    // ------------------------------------------------------------ mapping --

    private fun buildUiState(
        currentForm: NewSessionForm,
        machines: List<Machine>,
        catalogs: CatalogState,
        directoryData: DirectoryData,
        flags: SpawnFlags,
    ): NewSessionUiState {
        val codex = catalogs.codex
        val availability = catalogs.availability
        val currentSuggestions = directoryData.suggestions
        val exists = directoryData.exists
        val stored = directoryData.stored
        val agent = currentForm.agent
        val selectedMachine = machines.firstOrNull { it.id == currentForm.machineId }
        val trimmed = currentForm.trimmedDirectory
        val directoryExists = if (trimmed.isEmpty()) null else exists[trimmed]
        val directoryOutsideRoots = trimmed in directoryData.outsideWorkspaceRoots

        val missingWorktreeDirectory =
            !directoryOutsideRoots && currentForm.sessionType == SESSION_TYPE_WORKTREE && trimmed.isNotEmpty() && directoryExists == false
        val needsCreationWarning =
            !directoryOutsideRoots && currentForm.sessionType == SESSION_TYPE_SIMPLE && trimmed.isNotEmpty() && directoryExists == false
        val directoryStatus = when {
            directoryOutsideRoots -> DirectoryStatusUi(strings.directoryOutsideWorkspaceRoots, isError = true)
            missingWorktreeDirectory -> DirectoryStatusUi(strings.worktreeMissing, isError = true)
            needsCreationWarning -> DirectoryStatusUi(
                if (flags.confirmed) strings.directoryMissingConfirm else strings.directoryMissing,
                isError = false,
            )
            directoryData.lookupError != null -> DirectoryStatusUi(directoryData.lookupError, isError = true)
            else -> null
        }

        val availableAgentIds = (availability as? AgentAvailabilityUi.Loaded)
            ?.agents
            ?.filter { entry -> entry.available && AgentFlavor.CREATABLE.any { it.id == entry.agent } }
            ?.map { it.agent }
            .orEmpty()
        val availabilityError = when (availability) {
            AgentAvailabilityUi.Loading -> null
            is AgentAvailabilityUi.Failed -> availability.message
            is AgentAvailabilityUi.Loaded -> if (availableAgentIds.isEmpty()) strings.noAvailableAgents else null
        }

        val modelOptions: List<OptionItem>? = when {
            agent == "claude" -> NewSessionCatalogs.CLAUDE_MODELS
            agent == "codex" && codex is CodexModelsUi.Loaded -> {
                listOf(OptionItem("auto", "Default")) + codex.models.map { OptionItem(it.id, it.displayName) }
            }
            agent == "codex" && (codex is CodexModelsUi.Loading || codex is CodexModelsUi.Failed) ->
                listOf(OptionItem("auto", "Default"))
            // codex Unsupported (old runner) and every other flavor: hidden.
            else -> null
        }

        val reasoningEffortOptions: List<OptionItem>? = if (agent == "codex" && codex !is CodexModelsUi.Unsupported) {
            val advertised = (codex as? CodexModelsUi.Loaded)
                ?.let { NewSessionLogic.codexReasoningEfforts(it.models, currentForm.model) }
            advertised?.let { efforts ->
                listOf(OptionItem("default", "Default")) +
                    efforts.map { OptionItem(it, NewSessionCatalogs.effortLabel(it)) }
            } ?: NewSessionCatalogs.CODEX_REASONING_EFFORTS
        } else {
            null
        }

        // Grok Auto gate (web PermissionField): only a literal false disables —
        // null (not probed/omitted/failed) keeps the option fully available.
        val grokAutoUnavailable = agent == "grok" && catalogs.grokAutoSupported == false
        val permission: PermissionUi = when {
            agent == "pi" || agent == "dsh" -> PermissionUi.Managed
            usesNativePermissionSelect(agent) -> PermissionUi.NativeSelect(
                PermissionModes.forFlavor(agent).map { mode ->
                    val unavailable = grokAutoUnavailable && mode == PermissionMode.Auto
                    OptionItem(
                        value = mode.wireId,
                        label = mode.label + if (unavailable) " (${strings.grokAutoUnavailable})" else "",
                        enabled = !unavailable,
                    )
                },
            )
            else -> PermissionUi.YoloToggle(hapiYoloNativeMode(agent)?.label)
        }

        val showFastMode = agent == "codex" && codex is CodexModelsUi.Loaded &&
            NewSessionLogic.codexModelAdvertisesFastTier(currentForm.model, codex.models)

        // Web `isLaunchPreferenceValidationPending` (codex slice): a restored
        // codex model/effort must not spawn before the catalog validated it.
        val codexValidationPending = agent == "codex" && codex is CodexModelsUi.Loading &&
            (currentForm.model != "auto" || currentForm.modelReasoningEffort != "default" || currentForm.serviceTier == "fast")

        val nameError = if (currentForm.sessionType == SESSION_TYPE_WORKTREE) {
            worktreeNameError(currentForm.worktreeName)?.let { strings.worktreeNameInvalid }
        } else {
            null
        }

        // Codex-import busy state (web isFormDisabled codex terms): a bulk
        // import or import-at-create locks the form. The scan's `loading` is
        // NOT a web term (web `isLoadingCodexImportSessions` only feeds the
        // section's button), so it must not lock either: the sheet can be
        // swiped away mid-scan and the load then outlives it, which would
        // leave the whole form disabled with nothing on screen saying why.
        // The section tracks the load through its own `loading` field.
        val codexImportState = flags.codexImport
        val codexImportBusy = codexImportState.importing || codexImportState.importingAtCreate
        // Pi twin (web isFormDisabled pi terms: importing flags; the scan's
        // loading counts too, matching the codex slice's Android reading).
        val piImportState = flags.piImport
        val piImportBusy = piImportState.loading ||
            piImportState.importing ||
            piImportState.importingAtCreate
        val formLocked = flags.isSpawning || codexImportBusy || piImportBusy
        val codexSection = CodexImportSectionUi(
            selectedTitle = codexImportState.selectedSession?.title,
            loading = codexImportState.loading,
            // A retained bulk-import failure (sheet dismissed mid-import or
            // after failing) renders here — the web twin toasts it instead.
            error = codexImportState.error ?: codexImportState.importError,
            busy = codexImportBusy,
            duplicateDetectError = codexImportState.duplicateDetectError,
            // A merge failure retained through a dismissed confirm renders
            // here — the confirm's own inline slot only exists while open.
            duplicateMergeError = codexImportState.duplicateMergeError
                ?.takeIf { !codexImportState.duplicateMergeConfirmOpen },
        )
        val piSection = PiImportSectionUi(
            selectedTitle = piImportState.selectedSession?.title,
            loading = piImportState.loading,
            // A bulk-import failure is rendered inside the open dialog; once
            // the sheet is dismissed (Back / scrim / swipe — allowed mid-import)
            // that surface is gone, so surface the retained failure here like
            // the codex section does for its retained importError. Scan errors
            // always show here. While the dialog is open the notice stays there
            // only, so it is never shown twice.
            error = piImportState.error
                ?: piImportState.failedNotice?.takeIf { !piImportState.open },
            busy = piImportBusy,
        )
        // Web `showPiLaunchConfig`: launch-only model/effort controls hide
        // while a pi history is selected — the import reopens the native
        // session as-is and they would silently not apply.
        val showPiLaunchConfig = agent != "pi" || piImportState.selectedSession == null

        return NewSessionUiState(
            form = currentForm,
            machines = machines.map { machineOption(it) },
            machinesLoading = machines.isEmpty() && !flags.machinesSettled,
            runnerSpawnError = formatRunnerSpawnError(selectedMachine),
            suggestions = currentSuggestions,
            recentPaths = currentForm.machineId?.let { stored.recentPaths[it] }.orEmpty(),
            directoryStatus = directoryStatus,
            agents = availableAgentIds.map { OptionItem(it, Flavors.label(it)) },
            agentAvailabilityLoading = availability is AgentAvailabilityUi.Loading,
            agentAvailabilityError = availabilityError,
            modelOptions = modelOptions,
            modelsLoading = agent == "codex" && codex is CodexModelsUi.Loading,
            modelsError = (codex as? CodexModelsUi.Failed)?.message?.let { strings.modelsFailedDetail.format(it) },
            effortOptions = if (agent == "claude") NewSessionCatalogs.CLAUDE_EFFORTS else null,
            reasoningEffortOptions = reasoningEffortOptions,
            permission = permission,
            grokAutoUnavailable = grokAutoUnavailable,
            showCollaborationMode = agent == "codex",
            collaborationModeOptions = CodexCollaborationMode.entries.map { OptionItem(it.wireId, it.label) },
            showFastMode = showFastMode,
            showCopilotAgentMode = agent == "copilot",
            copilotAgentModeOptions = CopilotAgentMode.entries.map { OptionItem(it.wireId, it.label) },
            worktreeNameError = nameError,
            isSpawning = flags.isSpawning,
            spawnError = flags.spawnError,
            canCreate = currentForm.machineId != null &&
                trimmed.isNotEmpty() &&
                !flags.isSpawning &&
                !codexImportBusy &&
                !piImportBusy &&
                !missingWorktreeDirectory &&
                !directoryOutsideRoots &&
                availability is AgentAvailabilityUi.Loaded &&
                currentForm.agent in availableAgentIds &&
                nameError == null &&
                !codexValidationPending,
            confirmCreateDirectory = flags.confirmed && needsCreationWarning,
            codexImport = codexSection,
            piImport = piSection,
            showPiLaunchConfig = showPiLaunchConfig,
            formLocked = formLocked,
        )
    }

    companion object {
        const val MSG_WORKTREE_MISSING = "Worktree sessions require an existing repository directory."
        const val MSG_DIRECTORY_MISSING = "Directory does not exist. Creating the session will create it automatically."
        const val MSG_DIRECTORY_MISSING_CONFIRM = "Directory does not exist. Tap Create again to create it automatically."

        /** `resolveHapiYoloPermissionMode` (`shared/src/agentConfig.ts`). */
        fun hapiYoloNativeMode(flavor: String?): PermissionMode? = when (flavor) {
            "claude", "grok" -> PermissionMode.BypassPermissions
            "agy" -> PermissionMode.AlwaysProceed
            "codex", "copilot", "cursor", "gemini", "kimi", "opencode" -> PermissionMode.Yolo
            else -> null
        }

        /** `getMachineOptionLabel` (web `MachineSelector`), minus capability-skew (TODO). */
        fun machineOption(machine: Machine): MachineOptionUi {
            val metadata = machine.metadata
            val title = metadata?.displayName?.takeIf { it.isNotBlank() }
                ?: metadata?.host
                ?: machine.id.take(8)
            val platform = metadata?.platform?.let { " ($it)" }.orEmpty()
            val version = metadata?.happyCliVersion?.let { " · CLI $it" }.orEmpty()
            val health = machine.health?.let { health ->
                listOfNotNull(
                    health.cpuPercent?.let { "CPU ${it.toInt()}%" },
                    health.memoryPercent?.let { "Mem ${it.toInt()}%" },
                ).joinToString(" · ").ifEmpty { null }
            }
            return MachineOptionUi(id = machine.id, label = "$title$platform$version", healthLabel = health)
        }

        /** `formatRunnerSpawnError` (`web/src/utils/formatRunnerSpawnError.ts`). */
        fun formatRunnerSpawnError(machine: Machine?): String? {
            val lastSpawnError = machine?.runnerState?.lastSpawnError.objOrNull ?: return null
            val message = lastSpawnError["message"].stringOrNull?.takeIf { it.isNotEmpty() } ?: return null
            val at = lastSpawnError["at"].longOrNull
            return if (at != null) {
                "$message (${DateFormat.getDateTimeInstance().format(Date(at))})"
            } else {
                message
            }
        }
    }
}
