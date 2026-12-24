package app.hapi.companion.feature.files

import app.hapi.protocol.git.GitStatusFiles
import app.hapi.protocol.git.GitStatusParser
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileSearchItem
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.SessionSummary
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.firstOrNull
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

// ------------------------------------------------------------- UI models --

/** Changes tab (web `useGitStatusFiles` + `files.tsx` Changes list). */
data class ChangesUiState(
    val loading: Boolean = true,
    /** null after load ⇒ git unavailable for this session (not a repo / no path). */
    val status: GitStatusFiles? = null,
    /** Banner text: status failure, or partial numstat failures. */
    val error: String? = null,
)

/** One row of the flattened Browse tree ([FilesViewModel.browse]). */
sealed interface BrowseRow {
    val depth: Int

    data class Dir(
        /** Session-root-relative path (`src/app`). */
        val path: String,
        val name: String,
        override val depth: Int,
        val expanded: Boolean,
    ) : BrowseRow

    data class File(
        val path: String,
        val name: String,
        override val depth: Int,
        val size: Long?,
        val modified: Long?,
    ) : BrowseRow

    /** Placeholder while a directory listing is in flight. */
    data class Loading(val parentPath: String, override val depth: Int) : BrowseRow

    /** Inline listing failure for one directory (web `DirectoryErrorRow`). */
    data class Error(val parentPath: String, override val depth: Int, val message: String) : BrowseRow
}

data class BrowseUiState(
    val rows: List<BrowseRow> = emptyList(),
    val showHidden: Boolean = false,
)

/** Search tab (debounced `GET /files?query=`). */
data class SearchUiState(
    val query: String = "",
    val loading: Boolean = false,
    val results: List<FileSearchItem> = emptyList(),
    val error: String? = null,
    /** True once a search for the current query completed (drives the empty state). */
    val searched: Boolean = false,
)

/** Directory-row download pipeline (web `DirectoryTree` `downloadingPath`). */
data class DownloadsUiState(
    /** Path currently being fetched; also single-flights new requests. */
    val inFlightPath: String? = null,
    /** Completed fetch waiting for the SAF picker; consumed by the UI. */
    val ready: FileDownload? = null,
    /** Populated when a fetch failed; cleared by [FilesViewModel.clearDownloadError]. */
    val error: String? = null,
    /** True once the startup check against persisted pending downloads has settled. */
    val recoveryChecked: Boolean = false,
)

/**
 * Fallback strings the files ViewModel needs (B-M5a Strings seam): defaults
 * are the pre-i18n English (JVM tests construct without arguments); production
 * passes resource-resolved values from the Navigation holder. The two diff
 * banners are `%1$s`-formatted with the failure detail.
 */
class FilesStrings(
    val gitStatusUnavailable: String = "Git status unavailable",
    val unstagedDiffUnavailable: String = "Unstaged diff unavailable: %1\$s",
    val stagedDiffUnavailable: String = "Staged diff unavailable: %1\$s",
    val unknownError: String = "unknown error",
    val listDirectoryFailed: String = "Failed to list directory",
    val searchFailed: String = "Failed to search files",
    val downloadFailedTitle: String = "Download failed",
    val downloadFailedDefault: String = "Failed to download file.",
)

/**
 * Files screen state: three independent tabs over the session's git/files
 * endpoints. Changes ports `useGitStatusFiles` (status + both numstat sides
 * merged in `:core:protocol`'s `GitStatusParser.buildGitStatusFiles`); Browse
 * is a lazily-expanded directory tree flattened to rows (dirs-first name sort
 * like web `directory-sort.ts`, plus an Android-only hidden-file toggle);
 * Search debounces the ripgrep-backed `/files` query.
 */
class FilesViewModel(
    private val sessionId: String,
    private val gateway: FilesGateway,
    private val scope: CoroutineScope,
    private val strings: FilesStrings = FilesStrings(),
    private val searchDebounceMs: Long = SEARCH_DEBOUNCE_MS,
    /** Sort used until [sortSource]'s first emission (web reads localStorage sync). */
    initialSort: DirectorySort = DirectorySort.DEFAULT,
    /** Persisted sort (web localStorage `hapi-directory-sort`); applied until the user overrides it. */
    private val sortSource: Flow<DirectorySort> = emptyFlow(),
    /** Persistence hook invoked on user-driven sort changes. */
    private val onSortChanged: suspend (DirectorySort) -> Unit = {},
    /** Persisted expanded-directory set (web sessionStorage `hapi-dir-expanded-{sessionId}`); applied on start until the user toggles. */
    private val expandedSource: Flow<Set<String>> = emptyFlow(),
    /** Persistence hook invoked on every user-driven expand/collapse (web writes on each change). */
    private val onExpandedChanged: suspend (Set<String>) -> Unit = {},
    /**
     * Pending-download recovery across process recreation: a surviving
     * persisted request re-launches its fetch once on start so a download
     * interrupted while the SAF picker was open can complete or report failure.
     */
    private val pendingDownloadSource: Flow<PendingDownloadRequest?> = flowOf(null),
    private val onPendingDownloadChanged: suspend (PendingDownloadRequest?) -> Unit = {},
    /** Session summaries for the workspace root (absolute-path copies). */
    private val sessions: Flow<List<SessionSummary>> = emptyFlow(),
) {
    private val changesState = MutableStateFlow(ChangesUiState())
    val changes: StateFlow<ChangesUiState> = changesState.asStateFlow()

    private val browseState = MutableStateFlow(BrowseUiState())
    val browse: StateFlow<BrowseUiState> = browseState.asStateFlow()

    private val searchState = MutableStateFlow(SearchUiState())
    val search: StateFlow<SearchUiState> = searchState.asStateFlow()

    private val sortState = MutableStateFlow(initialSort)
    /** Current tree/search sort (web `directorySort` state + localStorage twin). */
    val sort: StateFlow<DirectorySort> = sortState.asStateFlow()

    private val downloadsState = MutableStateFlow(DownloadsUiState())
    val downloads: StateFlow<DownloadsUiState> = downloadsState.asStateFlow()

    private val workspacePathState = MutableStateFlow<String?>(null)
    /**
     * The session's working directory (`session.metadata.path`), resolving the
     * "Copy absolute path" menu item (web `resolveAbsoluteFilePath` input).
     */
    val workspacePath: StateFlow<String?> = workspacePathState.asStateFlow()

    /** null = never requested; entries null while loading. */
    private data class DirNode(val entries: List<DirectoryEntry>? = null, val error: String? = null) {
        val loading: Boolean get() = entries == null && error == null
    }

    private val nodes = MutableStateFlow<Map<String, DirNode>>(emptyMap())
    private val expanded = MutableStateFlow<Set<String>>(emptySet())
    private val queryInput = MutableStateFlow("")
    /** Latest raw search results, re-sorted in place when the sort changes. */
    @Volatile private var latestResults: List<FileSearchItem> = emptyList()
    /** Written from the main thread in [setSort], read by [sortSource] collection on [scope]. */
    @Volatile private var sortOverridden = false
    /** Serializes startup recovery checks against main-thread download actions. */
    private val downloadLock = Any()
    private var recoveryReadCompleted = false
    private var pendingClearAfterRecovery = false
    /** Written from the main thread, read by the startup check on [scope]. */
    @Volatile private var downloadInteracted = false
    private var downloadJob: Job? = null
    private val pendingDownloadPersist = OrderedWriteQueue(scope)
    /** Serializes sort persistence writes in interaction order (same guarantee as expand). */
    private val sortPersist = OrderedWriteQueue(scope)
    /** Serializes expand persistence writes in interaction order (same guarantee as sort). */
    private val expandPersist = OrderedWriteQueue(scope)
    /**
     * First user expand/collapse stops the persisted set from re-applying.
     * Written from the main thread (row tap), read by the [expandedSource]
     * collector on [scope]'s dispatcher — volatile for visibility across those
     * threads, like [downloadInteracted].
     */
    @Volatile private var expandedOverridden = false
    private var started = false

    fun start() {
        if (started) return
        started = true
        refreshChanges()
        loadDirectory(ROOT)
        scope.launch {
            queryInput.collectLatest { query ->
                if (query.isBlank()) {
                    latestResults = emptyList()
                    searchState.value = SearchUiState(query = query)
                    return@collectLatest
                }
                delay(searchDebounceMs)
                runSearch(query)
            }
        }
        scope.launch {
            sortSource.collect { persisted ->
                if (!sortOverridden && persisted != sortState.value) {
                    applySort(persisted)
                }
            }
        }
        scope.launch {
            // Web reads the expand set once on tree mount (DirectoryTree
            // useState initializer); the async read applies it here, then
            // loads each restored directory's children.
            expandedSource.collect { stored ->
                if (!expandedOverridden && stored != expanded.value) {
                    expanded.value = stored
                    rebuildBrowse()
                    for (path in stored) loadDirectory(path)
                }
            }
        }
        scope.launch {
            sessions.collect { summaries ->
                val path = summaries.firstOrNull { it.id == sessionId }?.metadata?.path
                if (path != workspacePathState.value) workspacePathState.value = path
            }
        }
        scope.launch {
            // Check the persisted request once on startup so a recreated process
            // resumes an interrupted download without risking post-consume echo loops.
            val persisted = pendingDownloadSource.firstOrNull()
            // Only a request whose picker actually opened is resumed: the system
            // still owes that picker's result, so this screen re-fetches the bytes
            // and waits for it. A request without the marker was left behind by a
            // download abandoned before its picker opened (the user left while the
            // bytes were loading) — resuming it would pop a picker nobody asked
            // for — so it is dropped instead. Once the user has acted here, their
            // own request write or clear owns the persisted slot.
            //
            // If the system redelivered the picker result before this read settled
            // (cold process recreation), markPickerResultReceived deferred clearing
            // DataStore until we captured `persisted`; flush that clear now.
            var resumeJob: Job? = null
            var clearPersisted = false
            synchronized(downloadLock) {
                recoveryReadCompleted = true
                val pickerResultPending = pendingClearAfterRecovery
                pendingClearAfterRecovery = false
                val idle = downloadsState.value.let { it.inFlightPath == null && it.ready == null && it.error == null }
                when {
                    downloadInteracted -> downloadsState.update { it.copy(recoveryChecked = true) }
                    persisted != null && persisted.pickerLaunched && idle -> {
                        downloadsState.value = DownloadsUiState(
                            inFlightPath = persisted.path,
                            recoveryChecked = true,
                        )
                        resumeJob = createDownloadJob(persisted.path, persisted.fileName, persist = false)
                        clearPersisted = pickerResultPending
                    }
                    persisted != null && idle -> {
                        downloadsState.update { it.copy(recoveryChecked = true) }
                        clearPersisted = true
                    }
                    else -> {
                        downloadsState.update { it.copy(recoveryChecked = true) }
                        clearPersisted = pickerResultPending
                    }
                }
            }
            if (clearPersisted) {
                clearPersistedPendingDownload(ifUntouched = true)
            }
            resumeJob?.start()
        }
    }

    // ------------------------------------------------------------- changes --

    fun refreshChanges() {
        scope.launch { loadChanges() }
    }

    private suspend fun loadChanges() {
        changesState.update { it.copy(loading = true, error = null) }

        val statusResult = try {
            gateway.gitStatus(sessionId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            changesState.value = ChangesUiState(
                loading = false,
                status = null,
                error = e.message ?: strings.gitStatusUnavailable,
            )
            return
        }
        if (!statusResult.success) {
            changesState.value = ChangesUiState(
                loading = false,
                status = null,
                error = statusResult.error ?: statusResult.stderr ?: strings.gitStatusUnavailable,
            )
            return
        }

        // Both numstat sides in parallel; a failed side degrades to zero
        // counts plus a banner note, never a failed tab (web parity).
        val (unstagedResult, stagedResult) = coroutineScope {
            val unstaged = async { runCatching { gateway.gitDiffNumstat(sessionId, staged = false) } }
            val staged = async { runCatching { gateway.gitDiffNumstat(sessionId, staged = true) } }
            unstaged.await() to staged.await()
        }

        val unstaged = unstagedResult.getOrNull()
        val staged = stagedResult.getOrNull()
        val status = GitStatusParser.buildGitStatusFiles(
            statusOutput = statusResult.stdout.orEmpty(),
            unstagedDiffOutput = if (unstaged?.success == true) unstaged.stdout.orEmpty() else "",
            stagedDiffOutput = if (staged?.success == true) staged.stdout.orEmpty() else "",
        )

        val errors = buildList {
            if (unstaged?.success != true) {
                add(strings.unstagedDiffUnavailable.format(describeNumstatFailure(unstaged, unstagedResult.exceptionOrNull())))
            }
            if (staged?.success != true) {
                add(strings.stagedDiffUnavailable.format(describeNumstatFailure(staged, stagedResult.exceptionOrNull())))
            }
        }

        changesState.value = ChangesUiState(
            loading = false,
            status = status,
            error = errors.joinToString(" ").ifEmpty { null },
        )
    }

    private fun describeNumstatFailure(
        result: GitCommandResponse?,
        exception: Throwable?,
    ): String = result?.error ?: result?.stderr ?: exception?.message ?: strings.unknownError

    // -------------------------------------------------------------- browse --

    fun toggleDirectory(path: String) {
        val wasExpanded = path in expanded.value
        expanded.update { if (wasExpanded) it - path else it + path }
        expandedOverridden = true
        val current = expanded.value
        // Ordered: rapid expand/collapse must reach DataStore in interaction
        // order, or an older snapshot can become the persisted value and
        // restore a directory the user last collapsed (review Minor).
        expandPersist.enqueue {
            try {
                onExpandedChanged(current)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort persistence; the in-memory tree is already updated.
            }
        }
        if (!wasExpanded && nodes.value[path] == null) {
            loadDirectory(path)
        } else {
            rebuildBrowse()
        }
    }

    fun setShowHidden(showHidden: Boolean) {
        browseState.update { it.copy(showHidden = showHidden) }
        rebuildBrowse()
    }

    /**
     * User-driven sort change (menu tap): applies immediately and persists.
     * Every explicit selection is persisted, including one equal to the
     * temporary default shown before [sortSource] first emits — that default
     * is not the stored preference, and [sortOverridden] stops the stored
     * value from applying, so skipping the write would resurrect it on reopen.
     * Only the redundant re-sort is skipped.
     */
    fun setSort(sort: DirectorySort) {
        sortOverridden = true
        if (sort != sortState.value) applySort(sort)
        persistSort(sort)
    }

    /**
     * Ordered: rapid sort changes must reach DataStore in interaction order,
     * or an older choice can become the persisted one (review, same class as
     * the expand-persistence ordering finding).
     */
    private fun persistSort(sort: DirectorySort) {
        sortPersist.enqueue {
            try {
                onSortChanged(sort)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort persistence; the in-memory sort is already applied.
            }
        }
    }

    private fun applySort(sort: DirectorySort) {
        sortState.value = sort
        rebuildBrowse()
        val results = latestResults
        if (results.isNotEmpty()) {
            searchState.update { it.copy(results = DirectorySortLogic.sortSearchItems(results, sort)) }
        }
    }

    /** Re-lists the root and every expanded directory. */
    fun refreshBrowse() {
        loadDirectory(ROOT)
        for (path in expanded.value) loadDirectory(path)
    }

    private fun loadDirectory(path: String) {
        nodes.update { it + (path to DirNode()) }
        rebuildBrowse()
        scope.launch {
            val node = try {
                val response = gateway.listDirectory(sessionId, path.ifEmpty { null })
                if (response.success) {
                    DirNode(entries = response.entries.orEmpty())
                } else {
                    DirNode(error = response.error ?: strings.listDirectoryFailed)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                DirNode(error = e.message ?: strings.listDirectoryFailed)
            }
            nodes.update { it + (path to node) }
            rebuildBrowse()
        }
    }

    private fun rebuildBrowse() {
        val rows = mutableListOf<BrowseRow>()
        appendChildren(ROOT, 0, rows)
        browseState.update { it.copy(rows = rows) }
    }

    private fun appendChildren(path: String, depth: Int, out: MutableList<BrowseRow>) {
        val node = nodes.value[path]
        when {
            node == null || node.loading -> out += BrowseRow.Loading(path, depth)
            node.error != null -> out += BrowseRow.Error(path, depth, node.error)
            else -> {
                val showHidden = browseState.value.showHidden
                val visible = node.entries.orEmpty()
                    .filter { showHidden || !it.name.startsWith(".") }
                    .sortedWith(DirectorySortLogic.entriesComparator(sortState.value))
                for (entry in visible) {
                    val childPath = if (path.isEmpty()) entry.name else "$path/${entry.name}"
                    when (entry.type) {
                        "directory" -> {
                            val isExpanded = childPath in expanded.value
                            out += BrowseRow.Dir(childPath, entry.name, depth, isExpanded)
                            if (isExpanded) appendChildren(childPath, depth + 1, out)
                        }
                        "file" -> out += BrowseRow.File(childPath, entry.name, depth, entry.size, entry.modified)
                        // 'other' entries (sockets, links, …) are dropped, like the web tree.
                    }
                }
            }
        }
    }

    // -------------------------------------------------------------- search --

    fun setSearchQuery(query: String) {
        searchState.update { it.copy(query = query) }
        queryInput.value = query
    }

    fun refreshSearch() {
        val query = queryInput.value
        if (query.isBlank()) return
        scope.launch { runSearch(query) }
    }

    private suspend fun runSearch(query: String) {
        searchState.update { it.copy(loading = true, error = null) }
        try {
            val response = gateway.searchFiles(sessionId, query, SEARCH_LIMIT)
            if (response.success) {
                latestResults = response.files.orEmpty()
                searchState.update {
                    it.copy(
                        loading = false,
                        results = DirectorySortLogic.sortSearchItems(latestResults, sortState.value),
                        error = null,
                        searched = true,
                    )
                }
            } else {
                latestResults = emptyList()
                searchState.update {
                    it.copy(
                        loading = false,
                        results = emptyList(),
                        error = response.error ?: strings.searchFailed,
                        searched = true,
                    )
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            latestResults = emptyList()
            searchState.update {
                it.copy(
                    loading = false,
                    results = emptyList(),
                    error = e.message ?: strings.searchFailed,
                    searched = true,
                )
            }
        }
    }

    // ------------------------------------------------------------ download --

    /**
     * Fetches [path]'s bytes for a directory-row download (web
     * `DirectoryTree.handleDownload`: `readSessionFile` → save; one download
     * at a time). On success [DownloadsUiState.ready] carries the payload for
     * the SAF picker; failures land in [DownloadsUiState.error]. The request is
     * persisted before the picker launches and cleared on completion,
     * cancellation, or reported failure so process death mid-flow recovers.
     */
    fun downloadFile(path: String, fileName: String) {
        val job = synchronized(downloadLock) {
            if (downloadsState.value.inFlightPath != null || downloadsState.value.ready != null) return
            downloadInteracted = true
            downloadsState.update { DownloadsUiState(inFlightPath = path, recoveryChecked = it.recoveryChecked) }
            createDownloadJob(path, fileName, persist = true)
        }
        job.start()
    }

    /**
     * Records that the SAF picker has been launched for the ready payload, so a
     * remount or process death while the picker is open never launches a second
     * one: the in-memory flag survives a composition remount (the ViewModel is
     * retained), and the persisted marker survives process death. Called right
     * before `launch`.
     */
    fun markPickerLaunched(ready: FileDownload) {
        val path = persistedPickerPath ?: ready.fileName
        pendingDownloadPersist.enqueue {
            try {
                onPendingDownloadChanged(
                    PendingDownloadRequest(path = path, fileName = ready.fileName, pickerLaunched = true),
                )
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort marker; the in-memory picker still works.
            }
        }
    }

    /** Path of the most recent fetch, backing the picker-outstanding marker. */
    @Volatile private var persistedPickerPath: String? = null

    /**
     * The picker returned a destination for the ready payload. From here the
     * save needs no process-death recovery — the returned Uri is retained by the
     * screen and the bytes are in memory — so the request is cleared now rather
     * than after the write: a screen that goes away mid-write would otherwise
     * leave a request that the next visit resumes with a picker nobody asked
     * for. A write that fails from here reports through the error snackbar.
     *
     * On cold process recreation the redelivered picker result can arrive
     * before [start]'s initial DataStore read completes; defer clearing until
     * that read settles so we never delete the persisted request before
     * recovery reads it.
     */
    fun markPickerResultReceived() {
        val shouldClearNow = synchronized(downloadLock) {
            if (recoveryReadCompleted || downloadInteracted) {
                true
            } else {
                pendingClearAfterRecovery = true
                false
            }
        }
        if (shouldClearNow) {
            clearPersistedPendingDownload()
        }
    }

    /** Caller must hold [downloadLock]; returns a lazy job to start outside the lock. */
    private fun createDownloadJob(path: String, fileName: String, persist: Boolean): Job {
        downloadJob?.cancel()
        persistedPickerPath = path
        val job = scope.launch(start = CoroutineStart.LAZY) {
            if (persist) {
                try {
                    pendingDownloadPersist.runOrdered {
                        onPendingDownloadChanged(PendingDownloadRequest(path, fileName))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Persistence failure must not block the in-memory download.
                }
            }
            val state = try {
                val response = gateway.readFile(sessionId, path)
                when {
                    !response.success || response.content == null -> failureState(response.error)
                    else -> {
                        val bytes = try {
                            Base64.getMimeDecoder().decode(response.content)
                        } catch (_: IllegalArgumentException) {
                            null
                        }
                        if (bytes == null) {
                            failureState(null)
                        } else {
                            DownloadsUiState(
                                ready = FileDownload(fileName, FileDownloads.FALLBACK_MIME, bytes),
                                recoveryChecked = downloadsState.value.recoveryChecked,
                            )
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failureState(e.message)
            }
            // Guard the write the way the cancel guards its reset: a job cancelled
            // after `readFile` returned has no suspension point left, so it would
            // otherwise land `ready` (or an error) on top of the reset state and
            // the screen would relaunch the picker. Checking under downloadLock
            // means a cancel landing mid-way still wins.
            val landed = synchronized(downloadLock) {
                if (isActive) {
                    downloadsState.update { current -> state.copy(recoveryChecked = current.recoveryChecked) }
                    true
                } else {
                    false
                }
            }
            if (landed && state.error != null) {
                clearPersistedPendingDownload()
            }
        }
        downloadJob = job
        return job
    }

    /** Clears a consumed payload after the SAF picker saved the file. */
    fun consumeReadyDownload() {
        val shouldClear = synchronized(downloadLock) {
            downloadInteracted = true
            if (downloadsState.value.ready != null) {
                downloadsState.update { DownloadsUiState(recoveryChecked = it.recoveryChecked) }
                true
            } else {
                false
            }
        }
        if (shouldClear) {
            clearPersistedPendingDownload()
        }
    }

    /** Cancels any active, ready, or persisted download (e.g., picker cancelled). */
    fun cancelPendingDownload() {
        synchronized(downloadLock) {
            downloadInteracted = true
            downloadJob?.cancel()
            downloadJob = null
            downloadsState.update { DownloadsUiState(recoveryChecked = it.recoveryChecked) }
        }
        clearPersistedPendingDownload()
    }

    private fun clearPersistedPendingDownload(ifUntouched: Boolean = false) {
        pendingDownloadPersist.enqueue {
            // Decided at write time, not at check time: a download the user
            // started in the meantime queued its own request ahead of this clear.
            if (ifUntouched && downloadInteracted) return@enqueue
            try {
                onPendingDownloadChanged(null)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Best-effort clear; UI state is already reset.
            }
        }
    }

    fun clearDownloadError() {
        downloadsState.update { it.copy(error = null) }
    }

    private fun failureState(detail: String?): DownloadsUiState = DownloadsUiState(
        error = detail?.takeIf { it.isNotBlank() } ?: strings.downloadFailedDefault,
        recoveryChecked = downloadsState.value.recoveryChecked,
    )

    private companion object {
        const val ROOT = ""
        const val SEARCH_DEBOUNCE_MS = 300L

        /** Web default limit (`useSessionFileSearch`). */
        const val SEARCH_LIMIT = 200
    }
}
