package app.hapi.companion.feature.newsession

import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import app.hapi.protocol.wire.LocalImportResult
import app.hapi.protocol.wire.LocalSessionItem
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** What a bulk import has to say of itself (web `addToast` of `*.success.*` / `*.failed.*`): shown by the screen as a toast. */
data class LocalImportNotice(val title: String, val body: String)

/**
 * One flavor's history import: the inline strip's selection and the list dialog's state. Web twins:
 * `useLocalSessionImport` (the scan and its generation guard), `LocalSessionImportDialog` (the checkboxes,
 * the directory filter, the query) and the flavor's lines of `NewSession/index.tsx`.
 */
data class LocalImportUiState(
    val open: Boolean = false,
    val loading: Boolean = false,
    val sessions: List<LocalSessionItem> = emptyList(),
    /** The machine the sessions were listed from (web `machineId` of the hook). */
    val machineId: String? = null,
    /** What the scan could not do, said under the strip (web `error`). */
    val error: String? = null,
    /** The session chosen to continue now (web `selected<Flavor>ImportSessionId`). */
    val selectedSessionId: String? = null,
    /** The dialog's checkboxes (web `selectedIds`). */
    val dialogSelection: Set<String> = emptySet(),
    /** A raw cwd or [LocalImportLogic.ALL_DIRECTORIES]. */
    val directory: String = LocalImportLogic.ALL_DIRECTORIES,
    val query: String = "",
    /** A bulk import in flight (web `isBulkImporting<Flavor>Sessions`). */
    val importing: Boolean = false,
    /** The import of a Create with a session chosen (web `isImporting<Flavor>Session`). */
    val importingAtCreate: Boolean = false,
    /**
     * What a bulk import that kept the dialog open came to — its failure, in the flavor's words. The web says
     * it in a toast over the dialog; the app's toasts are under a dialog window, so the dialog says it too.
     */
    val notice: String? = null,
) {
    val selectedSession: LocalSessionItem?
        get() = selectedSessionId?.let { id -> sessions.firstOrNull { it.id == id } }

    val busy: Boolean get() = loading || importing || importingAtCreate
}

/** Outcome of the import of a Create (import → reopen). */
sealed interface LocalImportAtCreateResult {
    /** [sessionId] is the reopened one, which navigation opens. */
    data class Imported(val sessionId: String) : LocalImportAtCreateResult

    /** [message] is said as the form's create error. */
    data class Failed(val message: String) : LocalImportAtCreateResult
}

/**
 * The history import of one flavor ([LocalImportFlavor]) — Claude, Cursor, OpenCode or DSH — on the create form.
 * It is the web's `useLocalSessionImport` with `auto: false` (the list is asked for when the picker opens), the
 * dialog's own state, and the two import paths: the bulk one from the dialog, and the single one of a Create
 * with a session chosen to continue.
 *
 * What it keeps to of the web:
 * - The scan is asked for with the form's directory and machine; a stale answer never touches state (web
 *   `loadGenerationRef`), and a `success:false` answer is the scan's error with an empty list.
 * - On the open edge the dialog starts from the strip's selection, all directories and an empty query; once
 *   the first scan has settled it narrows to the form's directory when that has sessions (web
 *   `directoryChosenRef`), never over a filter the user already changed.
 * - Confirm with one checked row chooses it on the strip — the form's directory becomes its cwd — and closes;
 *   more than one is the bulk import.
 * - The bulk import says what came of it as the web's toasts: imported rows (`hapiSessionId`, no error,
 *   created or appended — Cursor's rows only when created) are the success, any failed row is the first
 *   failure's sentence — and the dialog stays open then; a batch without a failure closes it and clears the
 *   strip. The session list is asked for again after a success.
 * - The import of a Create sends the session with the form's launch choices; its row is found by the session's
 *   id, a per-row error is said in the flavor's words, and the Hapi session it made is reopened.
 */
class LocalImportController(
    private val scope: CoroutineScope,
    private val flavor: LocalImportFlavor,
    private val gateway: LocalImportGateway,
    private val strings: LocalImportStrings,
    /** The form's directory becomes the session's cwd (web `setDirectory(session.cwd.trim())`). */
    private val applyDirectory: (String) -> Unit = {},
    /** The session list is asked for again after a successful bulk import (web `refetchSessions`). */
    private val refreshSessions: suspend () -> Unit = {},
    /** Where what a bulk import came to is said (web `addToast`). */
    private val say: (LocalImportNotice) -> Unit = {},
) {
    private val mutable = MutableStateFlow(LocalImportUiState())
    val state: StateFlow<LocalImportUiState> = mutable.asStateFlow()

    /** The flavor's words, for whoever draws with them. */
    val words: LocalImportStrings get() = strings

    /** The form's context as of the latest open (the web hook reads the form's state). */
    private var currentDirectory: String = ""
    private var formMachineId: String = ""

    /** Web `loadGenerationRef`. */
    private var loadGeneration = 0
    private var loadJob: Job? = null

    /** Web `directoryChosenRef`: the default filter was applied, or the user picked one. */
    private var directoryChosen = false

    // ------------------------------------------------------------ the strip --

    /** The strip's Choose-history (web `onChooseHistory`): open the dialog and ask for the list. */
    fun openDialog(directory: String, machineId: String) {
        update { it.copy(open = true) }
        directoryChosen = false
        update {
            it.copy(
                dialogSelection = it.selectedSessionId?.let { id -> setOf(id) } ?: emptySet(),
                directory = LocalImportLogic.ALL_DIRECTORIES,
                query = "",
                notice = null,
            )
        }
        load(directory, machineId)
    }

    fun close() = update { it.copy(open = false) }

    fun toggle(sessionId: String) {
        val current = state.value
        if (current.importing || current.loading) return
        update {
            it.copy(dialogSelection = if (sessionId in it.dialogSelection) it.dialogSelection - sessionId else it.dialogSelection + sessionId)
        }
    }

    /** The filtered rows, checked — replacing what was checked (web Select all). */
    fun selectAll() {
        val current = state.value
        if (current.importing) return
        val filtered = LocalImportLogic.filterSessions(current.sessions, current.directory, current.query)
        if (filtered.isEmpty()) return
        update { it.copy(dialogSelection = LinkedHashSet(filtered.map { session -> session.id })) }
    }

    fun clearSelection() {
        if (state.value.importing) return
        update { it.copy(dialogSelection = emptySet()) }
    }

    fun setDirectory(directory: String) {
        if (state.value.importing) return
        directoryChosen = true
        update { it.copy(directory = directory) }
    }

    fun setQuery(query: String) {
        if (state.value.importing) return
        update { it.copy(query = query) }
    }

    /**
     * The dialog's Confirm (web `onConfirm`): one checked row is chosen on the strip and the dialog closes —
     * unless the row is no longer listed, which leaves the dialog open; more than one is the bulk import.
     */
    fun confirm() {
        val current = state.value
        if (current.importing || current.loading) return
        val checked = current.dialogSelection.toList()
        when (checked.size) {
            0 -> return
            1 -> {
                val session = current.sessions.firstOrNull { it.id == checked[0] } ?: return
                selectInline(session)
                close()
            }
            else -> bulkImport(checked)
        }
    }

    /** The strip's Clear (web `onClear`). */
    fun clearInlineSelection() = update { it.copy(selectedSessionId = null) }

    /**
     * Web `handleBulkImport<Flavor>Sessions`: the whole checked batch, with the form's trimmed directory and
     * the listing machine (the form's as the fallback). What came of it is said as the web's toasts; the dialog
     * stays open when a row failed, else it closes and the strip is cleared.
     */
    fun bulkImport(sessionIds: List<String>) {
        val current = state.value
        if (current.importing || current.loading || sessionIds.isEmpty()) return
        update { it.copy(importing = true, notice = null) }
        scope.launch {
            try {
                val result = gateway.importLocalSessions(
                    flavor,
                    LocalImportRequest(
                        sessionIds = sessionIds,
                        cwd = currentDirectory.trim().ifEmpty { null },
                        machineId = current.machineId ?: formMachineId.ifEmpty { null },
                    ),
                )
                val imported = LocalImportLogic.countImported(result.results, createdOnly = flavor == LocalImportFlavor.Cursor)
                val failed = result.results.filter { it.error != null }
                if (imported > 0) {
                    say(LocalImportNotice(strings.successTitle, strings.success(imported)))
                    runCatching { refreshSessions() }
                    performLoad(currentDirectory, formMachineId, ++loadGeneration)
                }
                if (failed.isNotEmpty()) {
                    val first = failed.first().error
                    val failure = strings.failed(failed.size, strings.formatError(first?.code, first?.message))
                    say(LocalImportNotice(strings.failedTitle, failure))
                    update { it.copy(notice = failure) }
                    return@launch
                }
                close()
                update { it.copy(selectedSessionId = null) }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                // Web: `apiErrorMessage(importError, failed.body)`.
                val message = LocalImportLogic.apiErrorMessage(error, strings.failedBody)
                say(LocalImportNotice(strings.failedTitle, message))
                update { it.copy(notice = message) }
            } finally {
                update { it.copy(importing = false) }
            }
        }
    }

    /**
     * The flavor's line of web `handleCreate`: the chosen session with the form's launch choices (the reopen
     * launches with what the import persisted). The row is found by the session's id; its error is said in the
     * flavor's words; the Hapi session it made is reopened, and that id is what navigation opens.
     */
    suspend fun importAtCreate(request: LocalImportRequest): LocalImportAtCreateResult {
        update { it.copy(importingAtCreate = true) }
        return try {
            val result = gateway.importLocalSessions(flavor, request)
            val imported = LocalImportLogic.rowFor(result.results, request.sessionIds.firstOrNull(), LocalImportResult::nativeSessionId)
            val itemError = imported?.error
            when {
                itemError != null -> LocalImportAtCreateResult.Failed(strings.formatError(itemError.code, itemError.message))
                else -> {
                    val hapiSessionId = imported?.hapiSessionId
                        ?: throw IllegalStateException(result.error?.trim()?.takeIf { it.isNotEmpty() } ?: strings.failedBody)
                    LocalImportAtCreateResult.Imported(gateway.reopenSession(hapiSessionId).sessionId)
                }
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            LocalImportAtCreateResult.Failed(LocalImportLogic.apiErrorMessage(error, strings.failedBody))
        } finally {
            update { it.copy(importingAtCreate = false) }
        }
    }

    /**
     * The agent was switched away from this flavor: the dialog closes, an answer on its way is dropped, and
     * the list, its machine and the strip's selection go (web clears the selection and bumps its generation).
     */
    fun resetForAgentChange() = reset(close = true)

    /** The machine changed (web `handleMachineChange`): the listing machine is gone, and so is what it listed. */
    fun resetForContextChange() = reset(close = false)

    private fun reset(close: Boolean) {
        loadJob?.cancel()
        ++loadGeneration
        update {
            it.copy(
                open = if (close) false else it.open,
                loading = false,
                sessions = emptyList(),
                machineId = null,
                error = null,
                selectedSessionId = null,
                notice = null,
            )
        }
    }

    // ---------------------------------------------------------- internals --

    /** Web `handleSelect<Flavor>ImportSession`: the strip takes the session, and its cwd is the form's directory. */
    private fun selectInline(session: LocalSessionItem) {
        update { it.copy(selectedSessionId = session.id) }
        LocalImportLogic.cwdOf(session)?.let(applyDirectory)
    }

    /** Web `refresh()`: ask for the list; an answer that is no longer the latest never touches state. */
    private fun load(directory: String, machineId: String) {
        currentDirectory = directory
        formMachineId = machineId
        loadJob?.cancel()
        val generation = ++loadGeneration
        // Said at once, as the web's `refresh()` says it — before the answer is waited for.
        update { it.copy(loading = true, error = null) }
        loadJob = scope.launch { performLoad(directory, machineId, generation) }
    }

    private suspend fun performLoad(directory: String, machineId: String, generation: Int) {
        try {
            val result = gateway.localSessions(flavor, directory.trim().ifEmpty { null }, machineId)
            if (generation != loadGeneration) return
            if (!result.success) {
                // Web: the error, an empty list, and the machine the answer names.
                update {
                    it.copy(
                        sessions = emptyList(),
                        machineId = result.machineId,
                        error = result.error ?: strings.failedBody,
                    )
                }
            } else {
                update { current ->
                    current.copy(
                        sessions = result.sessions,
                        machineId = result.machineId ?: machineId,
                        // The strip's choice survives while its session is still listed.
                        selectedSessionId = current.selectedSessionId?.takeIf { id -> result.sessions.any { it.id == id } },
                    )
                }
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (generation != loadGeneration) return
            update { it.copy(sessions = emptyList(), machineId = null, error = LocalImportLogic.apiErrorMessage(error, strings.failedBody)) }
        } finally {
            if (generation == loadGeneration) {
                update { it.copy(loading = false) }
                applyDirectoryDefault()
            }
        }
    }

    /**
     * Web's second init effect, which waits for the scan to settle: the filter becomes the form's directory when
     * that has sessions, else all directories — once per opening, and never over one the user picked.
     */
    private fun applyDirectoryDefault() {
        val current = state.value
        if (!current.open || directoryChosen) return
        directoryChosen = true
        val options = LocalImportLogic.directoryOptions(current.sessions)
        val formCwd = currentDirectory.trim().takeIf { it.isNotEmpty() }
        update { it.copy(directory = if (formCwd != null && formCwd in options) formCwd else LocalImportLogic.ALL_DIRECTORIES) }
    }

    private fun update(transform: (LocalImportUiState) -> LocalImportUiState) {
        mutable.value = transform(mutable.value)
    }
}
