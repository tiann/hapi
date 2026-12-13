package app.hapi.companion.feature.files

import app.hapi.companion.feature.chat.FollowSupersedingSession
import app.hapi.companion.feature.chat.ObservedSupersession
import app.hapi.protocol.git.GitStatusFiles
import app.hapi.protocol.git.GitStatusParser
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileSearchItem
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.SessionSummary
import java.util.Base64
import java.util.Locale
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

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

    /** A folder that is open and has nothing in it (web `files.directories.empty`). */
    data class Empty(val parentPath: String, override val depth: Int) : BrowseRow
}

data class BrowseUiState(
    val rows: List<BrowseRow> = emptyList(),
)

/** The page's two tabs (web `FilesTab`; kept in localStorage `hapi-files-tab`, `changes` first). */
enum class FilesTab {
    CHANGES,
    DIRECTORIES;

    val storageKey: String get() = if (this == CHANGES) "changes" else "directories"

    companion object {
        fun fromStorageKey(value: String?): FilesTab? = when (value) {
            "changes" -> CHANGES
            "directories" -> DIRECTORIES
            else -> null
        }
    }
}

/** Search tab (debounced `GET /files?query=`). */
data class SearchUiState(
    val query: String = "",
    val loading: Boolean = false,
    val results: List<FileSearchItem> = emptyList(),
    val error: String? = null,
    /** Web `pathSearch`: what was searched for is a path; says which empty sentence applies. */
    val pathSearch: Boolean = false,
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
)

/**
 * Fallback strings the files ViewModel needs (B-M5a Strings seam): defaults
 * are the pre-i18n English (JVM tests construct without arguments); production
 * passes resource-resolved values from the Navigation holder. The two diff
 * banners are `%1$s`-formatted with the failure detail.
 */
class FilesStrings(
    val gitStatusUnavailable: String = "Git status unavailable.",
    val gitStatusUnavailableWithDetail: String = "Git status unavailable: %1\$s",
    val unstagedDiffUnavailable: String = "Unstaged diff unavailable: %1\$s",
    val stagedDiffUnavailable: String = "Staged diff unavailable: %1\$s",
    val unknownError: String = "unknown error",
    val listDirectoryFailed: String = "Failed to list directory.",
    val listDirectoryFailedWithDetail: String = "Failed to list directory: %1\$s",
    val searchFailed: String = "Failed to search files.",
    val searchFailedWithDetail: String = "Failed to search files: %1\$s",
    val downloadFailedTitle: String = "Download failed",
    val downloadFailedDefault: String = "Failed to download file.",
)

/**
 * A page that hangs off one session — the files browser, the file viewer, the
 * terminal — moving with the conversation when the hub hands it to a newer id
 * (`metadata.supersededBySessionId`: a resume, a reopen, a merge).
 *
 * The rule is the chat's own ([FollowSupersedingSession], web
 * `SessionDetailRoute`'s `observedSessionRef`): only a supersession that
 * *appears while the page is open* moves it. A session that was already
 * superseded when the page opened was opened by name, on purpose — and a
 * replacement never chases a replacement.
 *
 * [observe] answers an id exactly once, on the transition, so the page reports
 * one move; the route replacement itself is the navigation layer's (a view
 * model knows nothing about routes).
 */
class SessionFollow(private val sessionId: String) {
    private var previous: ObservedSupersession? = null

    /** The newer session this page has been handed to, or null while it stays where it is. */
    var target: String? = null
        private set

    /** One look at the session's `supersededBySessionId`; the id to move to, or null. */
    fun observe(supersededBySessionId: String?): String? {
        if (target != null) return null
        val superseder = FollowSupersedingSession.getSupersedingSessionId(sessionId, supersededBySessionId)
        val follow = FollowSupersedingSession.shouldFollowSupersedingSession(previous, sessionId, superseder)
        previous = ObservedSupersession(sessionId, superseder)
        if (!follow || superseder == null) return null
        target = superseder
        return superseder
    }
}

/**
 * Files screen state: three independent tabs over the session's git/files
 * endpoints. Changes ports `useGitStatusFiles` (status + both numstat sides
 * merged in `:core:protocol`'s `GitStatusParser.buildGitStatusFiles`); Browse
 * is a lazily-expanded directory tree flattened to rows (dirs-first name sort
 * like web `directory-sort.ts`; dot entries are listed as the web lists them);
 * Search debounces the ripgrep-backed `/files` query.
 */
class FilesViewModel(
    /** The session whose files these are; the page's scroll memory is keyed on it. */
    val sessionId: String,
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
    /** Session summaries for the workspace root (absolute-path copies). */
    private val sessions: Flow<List<SessionSummary>> = emptyFlow(),
    /** Persisted tab (web localStorage `hapi-files-tab`); applied until the user picks one. */
    private val tabSource: Flow<FilesTab> = emptyFlow(),
    /** Persistence hook invoked on user-driven tab changes. */
    private val onTabChanged: suspend (FilesTab) -> Unit = {},
    /**
     * The language names sort in (web `useTranslation().locale` handed to
     * `sortDirectoryEntries`): the app's own locale unless a caller says
     * otherwise, read at every sort so a language switch re-reads it.
     */
    private val localeProvider: () -> Locale = { Locale.getDefault() },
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

    private val tabState = MutableStateFlow(FilesTab.CHANGES)
    /** The tab the page is on (web `activeTab`). */
    val tab: StateFlow<FilesTab> = tabState.asStateFlow()
    private var tabOverridden = false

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
    // Web `readExpanded`: a session never remembered starts with the root open.
    private val expanded = MutableStateFlow<Set<String>>(setOf(ROOT))
    private val queryInput = MutableStateFlow("")
    /** Latest raw search results, re-sorted in place when the sort changes. */
    private var latestResults: List<FileSearchItem> = emptyList()
    private var sortOverridden = false
    /** First user expand/collapse stops the persisted set from re-applying. */
    private var expandedOverridden = false
    private var started = false
    /** Caps concurrent `listDirectory` RPCs when restoring expanded trees or refreshing. */
    private val restoreDirSemaphore = Semaphore(MAX_CONCURRENT_DIR_LOADS)

    private val followState = MutableStateFlow<String?>(null)
    /**
     * The newer session this page moves to when the hub hands the conversation
     * over after the page opened ([SessionFollow]), or null. The navigation
     * layer replaces the route with it; this page never navigates itself.
     */
    val followTarget: StateFlow<String?> = followState.asStateFlow()
    private val sessionFollow = SessionFollow(sessionId)

    /**
     * The page entered (web: the files route's queries mounting, `DirectoryTree`
     * with them). The first entry reads everything it shows; every later entry
     * reads what the open tab shows again **in the background** — the rows in
     * hand stay put while the answer is out (a `useQuery` remount refetches with
     * its cached `data`, never a skeleton), and the expanded folders and every
     * list's scroll place are left as they were. See [refreshCurrentTab].
     */
    fun start() {
        if (started) {
            refreshCurrentTab()
            return
        }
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
                    for (path in stored) loadDirectory(path, throttle = true)
                }
            }
        }
        scope.launch {
            tabSource.collect { stored ->
                if (!tabOverridden && stored != tabState.value) tabState.value = stored
            }
        }
        scope.launch {
            sessions.collect { summaries ->
                val summary = summaries.firstOrNull { it.id == sessionId }
                val path = summary?.metadata?.path
                if (path != workspacePathState.value) {
                    workspacePathState.value = path
                    rebuildBrowse() // the root row is named by the session's path
                }
                // The hub handed this conversation to a newer id: the page moves
                // with it (only a supersession that arrived after the page opened).
                // A row the list has not answered for yet is no observation at
                // all — an empty list says nothing about this session, and
                // reading it as "not superseded" would make a page opened on an
                // already-superseded session follow it after all.
                if (summary != null) {
                    sessionFollow.observe(summary.metadata?.supersededBySessionId)?.let { followState.value = it }
                }
            }
        }
    }

    /**
     * Re-entry into the page: the tab that is showing is read again without
     * anything on screen moving first (web `files.tsx` remount + `DirectoryTree`'s
     * per-folder queries refetching on mount).
     */
    private fun refreshCurrentTab() {
        when (tabState.value) {
            FilesTab.CHANGES -> scope.launch { loadChanges(background = true) }
            FilesTab.DIRECTORIES -> {
                // DirectoryTree is mounted root-first: a re-entry re-lists the
                // root as well as every folder the operator left open.
                loadDirectory(ROOT, throttle = true, keepEntries = true)
                for (path in expanded.value - ROOT) loadDirectory(path, throttle = true, keepEntries = true)
            }
        }
    }

    // ------------------------------------------------------------- changes --

    fun refreshChanges() {
        scope.launch { loadChanges() }
    }

    /**
     * [background] is the re-entry read: the list in hand is not taken down for
     * it — no `loading` over rows that are showing, and a failed read leaves
     * them with the banner beside them (react-query keeps `data` through a
     * failed refetch and surfaces the error on top of it).
     */
    private suspend fun loadChanges(background: Boolean = false) {
        val shown = changesState.value
        val keepList = background && shown.status != null
        if (!keepList) {
            changesState.update { it.copy(loading = true, error = null) }
        }

        // Web `useGitStatusFiles`: a status that did not come is an error and no list; the words are `formatGitStatusError`'s.
        val statusResult = try {
            gateway.gitStatus(sessionId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            changesState.value = failedChanges(formatGitStatusError(e.message, strings), keepList, shown)
            return
        }
        if (!statusResult.success) {
            changesState.value = failedChanges(
                formatGitStatusError(statusResult.error ?: statusResult.stderr, strings),
                keepList,
                shown,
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

    /** A status that did not come: the list it had stays (a background read), or is replaced by the failure. */
    private fun failedChanges(error: String, keepList: Boolean, shown: ChangesUiState): ChangesUiState =
        if (keepList) shown.copy(loading = false, error = error) else ChangesUiState(loading = false, status = null, error = error)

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
        scope.launch { onExpandedChanged(current) }
        if (!wasExpanded && nodes.value[path] == null) {
            loadDirectory(path)
        } else {
            rebuildBrowse()
        }
    }

    /** Web `handleTabChange`: the tab is remembered with the pick. */
    fun setTab(tab: FilesTab) {
        tabOverridden = true
        if (tab == tabState.value) return
        tabState.value = tab
        scope.launch { onTabChanged(tab) }
    }

    /** The page's refresh (web `handleRefresh`): the search when there is a query, else the open tab's own list. */
    fun refresh() {
        when {
            queryInput.value.isNotBlank() -> refreshSearch()
            tabState.value == FilesTab.DIRECTORIES -> refreshBrowse()
            else -> refreshChanges()
        }
    }

    /** User-driven sort change (menu tap): applies immediately and persists. */
    fun setSort(sort: DirectorySort) {
        sortOverridden = true
        if (sort == sortState.value) return
        applySort(sort)
        scope.launch { onSortChanged(sort) }
    }

    private fun applySort(sort: DirectorySort) {
        sortState.value = sort
        rebuildBrowse()
        if (latestResults.isNotEmpty()) {
            searchState.update {
                it.copy(results = DirectorySortLogic.sortSearchItems(latestResults, sort, localeProvider()))
            }
        }
    }

    /** Re-lists every folder that is open — the root too when it is, for it is listed like any other (it was asked for twice before). */
    fun refreshBrowse() {
        for (path in expanded.value) loadDirectory(path, throttle = true)
    }

    private fun loadDirectory(path: String, throttle: Boolean = false, keepEntries: Boolean = false) {
        // A re-entry read leaves the folder exactly as it is until its answer lands:
        // no placeholder row, no skeleton, no rebuild (so nothing re-measures above
        // the list's scroll place either).
        if (!keepEntries || nodes.value[path] == null) {
            nodes.update { it + (path to DirNode()) }
            rebuildBrowse()
        }
        scope.launch {
            val fetch: suspend () -> DirNode = {
                try {
                    val response = gateway.listDirectory(sessionId, path.ifEmpty { null })
                    if (response.success) {
                        DirNode(entries = response.entries.orEmpty())
                    } else {
                        DirNode(error = formatDirectoryError(response.error, strings))
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    DirNode(error = formatDirectoryError(e.message, strings))
                }
            }
            val node = if (throttle) restoreDirSemaphore.withPermit { fetch() } else fetch()
            nodes.update { it + (path to node) }
            rebuildBrowse()
        }
    }

    private fun rebuildBrowse() {
        val rows = mutableListOf<BrowseRow>()
        val rootOpen = ROOT in expanded.value
        rows += BrowseRow.Dir(ROOT, rootLabel(), depth = 0, expanded = rootOpen)
        if (rootOpen) appendChildren(ROOT, 1, rows)
        browseState.update { it.copy(rows = rows) }
    }

    /** Web `rootLabel`: the last name of the session's path (`/Users/me/code/hapi` → `hapi`); the session's id when there is no path. */
    internal fun rootLabel(): String {
        val base = workspacePathState.value ?: sessionId
        return base.split('/', '\\').filter { it.isNotEmpty() }.lastOrNull() ?: base
    }

    private fun appendChildren(path: String, depth: Int, out: MutableList<BrowseRow>) {
        val node = nodes.value[path]
        when {
            node == null || node.loading -> out += BrowseRow.Loading(path, depth)
            node.error != null -> out += BrowseRow.Error(path, depth, node.error)
            else -> {
                val visible = node.entries.orEmpty()
                    .sortedWith(DirectorySortLogic.entriesComparator(sortState.value, localeProvider()))
                // Web: an open folder with no folder and no file in it says so, at the children's indent.
                if (visible.isEmpty()) out += BrowseRow.Empty(path, depth)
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
                        results = DirectorySortLogic.sortSearchItems(latestResults, sortState.value, localeProvider()),
                        error = null,
                        searched = true,
                        pathSearch = response.pathSearch == true,
                    )
                }
            } else {
                latestResults = emptyList()
                searchState.update {
                    it.copy(
                        loading = false,
                        results = emptyList(),
                        error = formatFileSearchError(response.error, strings),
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
                    error = formatFileSearchError(e.message, strings),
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
     * the SAF picker; failures land in [DownloadsUiState.error].
     */
    fun downloadFile(path: String, fileName: String) {
        if (downloadsState.value.inFlightPath != null || downloadsState.value.ready != null) return
        downloadsState.value = DownloadsUiState(inFlightPath = path)
        scope.launch {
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
                            DownloadsUiState(ready = FileDownload(fileName, FileDownloads.FALLBACK_MIME, bytes))
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                failureState(e.message)
            }
            downloadsState.value = state
        }
    }

    /** Clears a consumed payload after the SAF picker resolved (or was cancelled). */
    fun consumeReadyDownload() {
        if (downloadsState.value.ready != null) {
            downloadsState.update { DownloadsUiState() }
        }
    }

    fun clearDownloadError() {
        downloadsState.update { it.copy(error = null) }
    }

    private fun failureState(detail: String?): DownloadsUiState = DownloadsUiState(
        error = detail?.takeIf { it.isNotBlank() } ?: strings.downloadFailedDefault,
    )

    private companion object {
        const val ROOT = ""
        const val SEARCH_DEBOUNCE_MS = 300L
        const val MAX_CONCURRENT_DIR_LOADS = 3

        /** Web default limit (`useSessionFileSearch`). */
        const val SEARCH_LIMIT = 200
    }
}
