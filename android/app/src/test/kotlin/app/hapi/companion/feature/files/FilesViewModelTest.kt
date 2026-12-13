@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.git.GitFileChange
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchItem
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

// ------------------------------------------------------------------ fakes --

internal class FakeFilesGateway : FilesGateway {
    var statusResult = GitCommandResponse(success = true, stdout = "")
    var unstagedNumstat = GitCommandResponse(success = true, stdout = "")
    var stagedNumstat = GitCommandResponse(success = true, stdout = "")
    var diffFileResult = GitCommandResponse(success = true, stdout = "")
    var readFileResult = FileReadResponse(success = true, content = "")
    var searchResult = FileSearchResponse(success = true, files = emptyList())
    var directories: MutableMap<String?, ListDirectoryResponse> = mutableMapOf()
    /** Per-path readFile overrides; [readFileResult] serves unmatched paths. */
    var readFiles: MutableMap<String, FileReadResponse> = mutableMapOf()
    var throwOnStatus: Exception? = null

    val diffFileCalls = mutableListOf<Pair<String, Boolean?>>()
    val searchCalls = mutableListOf<Pair<String, Int>>()
    val listDirectoryCalls = mutableListOf<String?>()
    val numstatCalls = mutableListOf<Boolean>()
    val statusCalls = mutableListOf<String>()
    val readFileCalls = mutableListOf<String>()

    /** Parks the next status read until it is completed (a slow hub: what the list shows meanwhile). */
    var statusGate: CompletableDeferred<Unit>? = null

    /** Parks the next directory listing until it is completed. */
    var directoryGate: CompletableDeferred<Unit>? = null

    override suspend fun gitStatus(sessionId: String): GitCommandResponse {
        throwOnStatus?.let { throw it }
        statusCalls += sessionId
        statusGate?.await()
        return statusResult
    }

    override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse {
        numstatCalls += staged
        return if (staged) stagedNumstat else unstagedNumstat
    }

    override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse {
        diffFileCalls += path to staged
        return diffFileResult
    }

    override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
        readFileCalls += path
        return readFiles[path] ?: readFileResult
    }

    override suspend fun searchFiles(sessionId: String, query: String, limit: Int): FileSearchResponse {
        searchCalls += query to limit
        return searchResult
    }

    override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse {
        listDirectoryCalls += path
        directoryGate?.await()
        return directories[path] ?: ListDirectoryResponse(success = true, entries = emptyList())
    }
}

class FilesViewModelTest {

    private fun TestScope.buildViewModel(
        gateway: FakeFilesGateway,
        initialSort: DirectorySort = DirectorySort.DEFAULT,
        sortSource: Flow<DirectorySort> = MutableStateFlow(initialSort),
        onSortChanged: suspend (DirectorySort) -> Unit = {},
        expandedSource: Flow<Set<String>> = MutableStateFlow(setOf("")),
        onExpandedChanged: suspend (Set<String>) -> Unit = {},
        sessions: Flow<List<SessionSummary>> = MutableStateFlow(emptyList()),
        tabSource: Flow<FilesTab> = MutableStateFlow(FilesTab.CHANGES),
        onTabChanged: suspend (FilesTab) -> Unit = {},
    ): FilesViewModel =
        FilesViewModel(
            sessionId = "s1",
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
            initialSort = initialSort,
            sortSource = sortSource,
            onSortChanged = onSortChanged,
            expandedSource = expandedSource,
            onExpandedChanged = onExpandedChanged,
            sessions = sessions,
            tabSource = tabSource,
            onTabChanged = onTabChanged,
        )

    // ------------------------------------------------------------- changes --

    private val porcelain = listOf(
        "# branch.head main",
        "1 M. N... 100644 100644 100644 aaaaaaaa bbbbbbbb staged.txt",
        "1 .M N... 100644 100644 100644 cccccccc dddddddd unstaged.txt",
        "1 MM N... 100644 100644 100644 eeeeeeee ffffffff both.txt",
        "? fresh.txt",
    ).joinToString("\n")

    @Test
    fun `changes tab merges status with both numstat sides`() = runTest {
        val gateway = FakeFilesGateway().apply {
            statusResult = GitCommandResponse(success = true, stdout = porcelain)
            unstagedNumstat = GitCommandResponse(success = true, stdout = "3\t1\tunstaged.txt\n2\t2\tboth.txt")
            stagedNumstat = GitCommandResponse(success = true, stdout = "5\t0\tstaged.txt\n1\t0\tboth.txt")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.changes.value
        assertEquals(false, state.loading)
        assertNull(state.error)
        val status = assertNotNull(state.status)
        assertEquals("main", status.branch)
        assertEquals(listOf(true, false).sorted(), gateway.numstatCalls.sorted())

        // Staged side takes counts from the staged numstat.
        assertEquals(listOf("staged.txt", "both.txt"), status.stagedFiles.map { it.fullPath })
        assertEquals(5, status.stagedFiles[0].linesAdded)
        assertEquals(1, status.stagedFiles[1].linesAdded)

        // Unstaged side: modified + both + untracked appended last.
        assertEquals(listOf("unstaged.txt", "both.txt", "fresh.txt"), status.unstagedFiles.map { it.fullPath })
        assertEquals(3, status.unstagedFiles[0].linesAdded)
        assertEquals(2, status.unstagedFiles[1].linesRemoved)
        assertEquals(GitFileChange.UNTRACKED, status.unstagedFiles[2].status)
    }

    /** Web `formatGitStatusError`: the hub's own sentence is given under the short one. */
    @Test
    fun `status failure surfaces error with no status`() = runTest {
        val gateway = FakeFilesGateway().apply {
            statusResult = GitCommandResponse(success = false, error = "Session path not available")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.changes.value
        assertNull(state.status)
        assertEquals("Git status unavailable: Session path not available", state.error)
        assertTrue(gateway.numstatCalls.isEmpty())
    }

    @Test
    fun `numstat failure degrades to zero counts plus banner`() = runTest {
        val gateway = FakeFilesGateway().apply {
            statusResult = GitCommandResponse(success = true, stdout = porcelain)
            unstagedNumstat = GitCommandResponse(success = false, stderr = "boom")
            stagedNumstat = GitCommandResponse(success = true, stdout = "5\t0\tstaged.txt")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.changes.value
        val status = assertNotNull(state.status)
        assertEquals(0, status.unstagedFiles[0].linesAdded)
        assertEquals(5, status.stagedFiles[0].linesAdded)
        assertEquals("Unstaged diff unavailable: boom", state.error)
    }

    @Test
    fun `transport failure on status maps to error state`() = runTest {
        val gateway = FakeFilesGateway().apply { throwOnStatus = IllegalStateException("offline") }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        assertNull(viewModel.changes.value.status)
        assertEquals("Git status unavailable: offline", viewModel.changes.value.error)
    }

    /** Web `formatGitStatusError` and its two neighbours: the hub's stock lines become the short sentence, anything else is quoted. */
    @Test
    fun `errors are worded as the web words them`() {
        val strings = FilesStrings()
        assertEquals("Git status unavailable.", formatGitStatusError(null, strings))
        assertEquals("Git status unavailable.", formatGitStatusError("  ", strings))
        assertEquals("Git status unavailable.", formatGitStatusError("Session unavailable", strings))
        assertEquals("Git status unavailable.", formatGitStatusError("Git status unavailable", strings))
        assertEquals("Git status unavailable: not a git repository", formatGitStatusError(" not a git repository ", strings))
        assertEquals("Failed to list directory.", formatDirectoryError("Failed to list directory", strings))
        assertEquals("Failed to list directory: denied", formatDirectoryError("denied", strings))
        assertEquals("Failed to search files.", formatFileSearchError("Session unavailable", strings))
        assertEquals("Failed to search files: ripgrep missing", formatFileSearchError("ripgrep missing", strings))
    }

    // -------------------------------------------------------------- browse --

    private fun dir(name: String) = DirectoryEntry(name = name, type = "directory")
    private fun file(name: String, size: Long? = null) = DirectoryEntry(name = name, type = "file", size = size)

    /** The tree starts with the session's folder as its root row, open; under it folders, then files — dot entries listed, as the web lists them. */
    @Test
    fun `root listing puts the session folder first then folders then files`() = runTest {
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(
                success = true,
                entries = listOf(
                    file("zeta.txt"),
                    dir("src"),
                    file(".env"),
                    dir(".git"),
                    file("Alpha.md"),
                    DirectoryEntry(name = "weird-socket", type = "other"),
                ),
            )
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val rows = viewModel.browse.value.rows
        assertEquals(listOf("s1", ".git", "src", ".env", "Alpha.md", "zeta.txt"), rows.map { rowName(it) })
        val root = rows[0] as BrowseRow.Dir
        assertEquals("", root.path)
        assertEquals(0, root.depth)
        assertTrue(root.expanded)
        assertEquals(1, rows[1].depth)
        assertTrue(rows.all { it !is BrowseRow.File || it.name != "weird-socket" }, "entries that are neither a folder nor a file are not listed")
    }

    /** The root row carries the last name of the session's path (web `rootLabel`); without a path, the session's id. */
    @Test
    fun `the root row is named by the session's path`() = runTest {
        val gateway = FakeFilesGateway().apply { directories[null] = ListDirectoryResponse(success = true, entries = emptyList()) }
        val sessions = MutableStateFlow(emptyList<SessionSummary>())
        val viewModel = buildViewModel(gateway, sessions = sessions)
        viewModel.start()
        advanceUntilIdle()
        assertEquals("s1", (viewModel.browse.value.rows[0] as BrowseRow.Dir).name)

        sessions.value = listOf(SessionSummary(id = "s1", active = true, metadata = SessionSummaryMetadata(path = "/Users/me/code/hapi")))
        advanceUntilIdle()
        assertEquals("hapi", (viewModel.browse.value.rows[0] as BrowseRow.Dir).name)
    }

    /** Web: a folder that is open and has nothing in it says so, at the children's indent. */
    @Test
    fun `an open folder with nothing in it has an empty row`() = runTest {
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(success = true, entries = listOf(dir("docs")))
            directories["docs"] = ListDirectoryResponse(success = true, entries = emptyList())
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()
        assertEquals(listOf("s1", "docs"), viewModel.browse.value.rows.map { rowName(it) }, "closed, nothing is said")

        viewModel.toggleDirectory("docs")
        advanceUntilIdle()
        assertEquals(listOf("s1", "docs", "<empty>"), viewModel.browse.value.rows.map { rowName(it) })
        assertEquals(2, (viewModel.browse.value.rows[2] as BrowseRow.Empty).depth)

        viewModel.toggleDirectory("docs")
        advanceUntilIdle()
        assertEquals(listOf("s1", "docs"), viewModel.browse.value.rows.map { rowName(it) })
    }

    @Test
    fun `expanding a directory lazily loads it exactly once`() = runTest {
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(success = true, entries = listOf(dir("src")))
            directories["src"] = ListDirectoryResponse(success = true, entries = listOf(file("app.ts", size = 10)))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.toggleDirectory("src")
        advanceUntilIdle()

        var rows = viewModel.browse.value.rows
        assertEquals(listOf("s1", "src", "app.ts"), rows.map { rowName(it) })
        assertEquals(2, (rows[2] as BrowseRow.File).depth)
        assertEquals("src/app.ts", (rows[2] as BrowseRow.File).path)

        // Collapse and re-expand: entries come from the cache, no second call.
        viewModel.toggleDirectory("src")
        viewModel.toggleDirectory("src")
        advanceUntilIdle()
        rows = viewModel.browse.value.rows
        assertEquals(listOf("s1", "src", "app.ts"), rows.map { rowName(it) })
        assertEquals(listOf(null, "src"), gateway.listDirectoryCalls)
    }

    @Test
    fun `directory failure renders an inline error row`() = runTest {
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(success = false, error = "denied")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val row = viewModel.browse.value.rows[1] as BrowseRow.Error
        assertEquals("Failed to list directory: denied", row.message)
        assertEquals(1, row.depth)
    }

    private fun rowName(row: BrowseRow): String = when (row) {
        is BrowseRow.Dir -> row.name
        is BrowseRow.File -> row.name
        is BrowseRow.Loading -> "<loading>"
        is BrowseRow.Error -> "<error>"
        is BrowseRow.Empty -> "<empty>"
    }

    // -------------------------------------------------------------- search --

    @Test
    fun `search debounces rapid typing into a single request`() = runTest {
        val gateway = FakeFilesGateway().apply {
            searchResult = FileSearchResponse(
                success = true,
                files = listOf(
                    FileSearchItem(fileName = "app.ts", filePath = "src", fullPath = "src/app.ts", fileType = "file"),
                ),
            )
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.setSearchQuery("a")
        advanceTimeBy(100)
        viewModel.setSearchQuery("ap")
        advanceTimeBy(100)
        viewModel.setSearchQuery("app")
        advanceUntilIdle()

        assertEquals(listOf("app" to 200), gateway.searchCalls)
        val state = viewModel.search.value
        assertEquals("app", state.query)
        assertTrue(state.searched)
        assertEquals(listOf("src/app.ts"), state.results.map { it.fullPath })
    }

    @Test
    fun `clearing the query resets results without a request`() = runTest {
        val gateway = FakeFilesGateway()
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.setSearchQuery("app")
        advanceUntilIdle()
        assertEquals(1, gateway.searchCalls.size)

        viewModel.setSearchQuery("")
        advanceUntilIdle()
        assertEquals(1, gateway.searchCalls.size)
        assertTrue(viewModel.search.value.results.isEmpty())
        assertEquals(false, viewModel.search.value.searched)
    }

    @Test
    fun `search failure surfaces the error`() = runTest {
        val gateway = FakeFilesGateway().apply {
            searchResult = FileSearchResponse(success = false, error = "ripgrep missing")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.setSearchQuery("x")
        advanceUntilIdle()

        assertEquals("Failed to search files: ripgrep missing", viewModel.search.value.error)
        assertTrue(viewModel.search.value.results.isEmpty())
    }

    /** Web `searchResults.isPathSearch` picks the empty sentence for a path; it is read off the answer and reset with the next search. */
    @Test
    fun `a search that named a path says so`() = runTest {
        val gateway = FakeFilesGateway().apply { searchResult = FileSearchResponse(success = true, files = emptyList(), pathSearch = true) }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.setSearchQuery("src/")
        advanceUntilIdle()
        assertTrue(viewModel.search.value.pathSearch)
        assertTrue(viewModel.search.value.searched)

        gateway.searchResult = FileSearchResponse(success = true, files = emptyList())
        viewModel.setSearchQuery("nothing")
        advanceUntilIdle()
        assertEquals(false, viewModel.search.value.pathSearch)
    }

    /** Web `hapi-files-tab`: the tab that was last open opens again, a pick is kept, and the first pick ends the stored one's say. */
    @Test
    fun `the tab is remembered and follows the stored one until it is picked`() = runTest {
        val stored = MutableStateFlow(FilesTab.DIRECTORIES)
        val picked = mutableListOf<FilesTab>()
        val gateway = FakeFilesGateway()
        val viewModel = buildViewModel(gateway, tabSource = stored, onTabChanged = { picked += it })
        assertEquals(FilesTab.CHANGES, viewModel.tab.value)
        viewModel.start()
        advanceUntilIdle()
        assertEquals(FilesTab.DIRECTORIES, viewModel.tab.value)
        assertTrue(picked.isEmpty())

        viewModel.setTab(FilesTab.CHANGES)
        advanceUntilIdle()
        assertEquals(listOf(FilesTab.CHANGES), picked)

        stored.value = FilesTab.DIRECTORIES
        advanceUntilIdle()
        assertEquals(FilesTab.CHANGES, viewModel.tab.value, "a pick of the user's is not undone by the stored one")

        viewModel.setTab(FilesTab.CHANGES)
        advanceUntilIdle()
        assertEquals(1, picked.size, "picking the open tab writes nothing")
    }

    /** Web `handleRefresh`: the search while there is a query, else the open tab's own list. */
    @Test
    fun `the page refresh asks again for what is showing`() = runTest {
        val gateway = FakeFilesGateway().apply {
            statusResult = GitCommandResponse(success = true, stdout = porcelain)
            unstagedNumstat = GitCommandResponse(success = true)
            stagedNumstat = GitCommandResponse(success = true)
            directories[null] = ListDirectoryResponse(success = true, entries = listOf(dir("src")))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()
        assertEquals(1, gateway.statusCalls.size)

        viewModel.refresh()
        advanceUntilIdle()
        assertEquals(2, gateway.statusCalls.size, "the 变更 tab asks git again")

        viewModel.setTab(FilesTab.DIRECTORIES)
        advanceUntilIdle()
        viewModel.refresh()
        advanceUntilIdle()
        assertEquals(2, gateway.statusCalls.size)
        assertEquals(2, gateway.listDirectoryCalls.count { it == null }, "the 目录 tab asks the folder again")

        viewModel.setSearchQuery("app")
        advanceUntilIdle()
        val searches = gateway.searchCalls.size
        viewModel.refresh()
        advanceUntilIdle()
        assertEquals(searches + 1, gateway.searchCalls.size, "with a query, the search runs again")
        assertEquals(2, gateway.statusCalls.size)
    }

    // ---------------------------------------------------------------- sort --

    @Test
    fun `setSort re-sorts cached browse rows and persists via the hook`() = runTest {
        val persisted = mutableListOf<DirectorySort>()
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(
                success = true,
                entries = listOf(
                    dir("src"),
                    file("big.bin", size = 10),
                    file("small.txt", size = 900),
                    file("mid.md", size = 100),
                ),
            )
        }
        val viewModel = buildViewModel(gateway, onSortChanged = { persisted += it })
        viewModel.start()
        advanceUntilIdle()
        assertEquals(listOf("s1", "src", "big.bin", "mid.md", "small.txt"), viewModel.browse.value.rows.map { rowName(it) })

        viewModel.setSort(DirectorySort(DirectorySortField.SIZE, DirectorySortDirection.DESC))
        advanceUntilIdle()

        // Dirs stay first regardless of field; files follow the size sort.
        assertEquals(
            listOf("s1", "src", "small.txt", "mid.md", "big.bin"),
            viewModel.browse.value.rows.map { rowName(it) },
        )
        assertEquals(
            DirectorySort(DirectorySortField.SIZE, DirectorySortDirection.DESC),
            viewModel.sort.value,
        )
        assertEquals(listOf(DirectorySort(DirectorySortField.SIZE, DirectorySortDirection.DESC)), persisted)
    }

    @Test
    fun `setSort re-orders already-loaded search results`() = runTest {
        val gateway = FakeFilesGateway().apply {
            searchResult = FileSearchResponse(
                success = true,
                files = listOf(
                    FileSearchItem(fileName = "b.txt", filePath = "", fullPath = "b.txt", fileType = "file"),
                    FileSearchItem(fileName = "a.txt", filePath = "", fullPath = "a.txt", fileType = "file"),
                ),
            )
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.setSearchQuery("txt")
        advanceUntilIdle()
        assertEquals(listOf("a.txt", "b.txt"), viewModel.search.value.results.map { it.fullPath })

        viewModel.setSort(DirectorySort(DirectorySortField.NAME, DirectorySortDirection.DESC))
        advanceUntilIdle()
        assertEquals(listOf("b.txt", "a.txt"), viewModel.search.value.results.map { it.fullPath })
    }

    @Test
    fun `sort source applies until the user overrides it`() = runTest {
        val source = MutableStateFlow(DirectorySort.DEFAULT)
        val gateway = FakeFilesGateway()
        val viewModel = buildViewModel(gateway, sortSource = source)
        viewModel.start()
        advanceUntilIdle()

        source.value = DirectorySort(DirectorySortField.MODIFIED, DirectorySortDirection.DESC)
        advanceUntilIdle()
        assertEquals(DirectorySort(DirectorySortField.MODIFIED, DirectorySortDirection.DESC), viewModel.sort.value)

        viewModel.setSort(DirectorySort(DirectorySortField.NAME, DirectorySortDirection.DESC))
        advanceUntilIdle()
        source.value = DirectorySort(DirectorySortField.SIZE, DirectorySortDirection.ASC)
        advanceUntilIdle()
        // First user choice wins; later source emissions are ignored.
        assertEquals(DirectorySort(DirectorySortField.NAME, DirectorySortDirection.DESC), viewModel.sort.value)
    }

    // -------------------------------------------------- expand persistence --

    @Test
    fun `toggleDirectory persists the expand set on every change`() = runTest {
        val persisted = mutableListOf<Set<String>>()
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(
                success = true,
                entries = listOf(dir("src"), file("a.txt")),
            )
            directories["src"] = ListDirectoryResponse(
                success = true,
                entries = listOf(file("nested.txt")),
            )
        }
        val viewModel = buildViewModel(gateway, onExpandedChanged = { persisted += it })
        viewModel.start()
        advanceUntilIdle()
        assertTrue(persisted.isEmpty())

        viewModel.toggleDirectory("src")
        advanceUntilIdle()
        assertTrue(viewModel.browse.value.rows.map { rowName(it) }.contains("nested.txt"))
        assertEquals(listOf<Set<String>>(setOf("", "src")), persisted)

        viewModel.toggleDirectory("src")
        advanceUntilIdle()
        assertFalse(viewModel.browse.value.rows.map { rowName(it) }.contains("nested.txt"))
        // Web writes on every expand AND collapse (`writeExpanded` both branches).
        assertEquals(listOf<Set<String>>(setOf("", "src"), setOf("")), persisted)
    }

    @Test
    fun `expanded source restores the tree until the user toggles`() = runTest {
        val source = MutableStateFlow<Set<String>>(setOf(""))
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(
                success = true,
                entries = listOf(dir("src"), dir("docs")),
            )
            directories["src"] = ListDirectoryResponse(
                success = true,
                entries = listOf(file("nested.txt")),
            )
            directories["docs"] = ListDirectoryResponse(
                success = true,
                entries = listOf(file("guide.md")),
            )
        }
        val viewModel = buildViewModel(gateway, expandedSource = source)
        viewModel.start()
        advanceUntilIdle()
        assertEquals(listOf("s1", "docs", "src"), viewModel.browse.value.rows.map { rowName(it) })

        // A persisted set applies on arrival and loads the restored directories.
        source.value = setOf("", "src")
        advanceUntilIdle()
        assertTrue(viewModel.browse.value.rows.map { rowName(it) }.contains("nested.txt"))
        assertTrue(gateway.listDirectoryCalls.contains("src"))

        // First user toggle stops the persisted set from re-applying.
        viewModel.toggleDirectory("src")
        advanceUntilIdle()
        assertFalse(viewModel.browse.value.rows.map { rowName(it) }.contains("nested.txt"))
        source.value = setOf("", "src", "docs")
        advanceUntilIdle()
        assertFalse(viewModel.browse.value.rows.map { rowName(it) }.contains("guide.md"))

        // A persisted set without the root: the tree starts folded (web reads what was last written).
        val folded = buildViewModel(gateway, expandedSource = MutableStateFlow(emptySet()))
        folded.start()
        advanceUntilIdle()
        assertEquals(listOf("s1"), folded.browse.value.rows.map { rowName(it) })
        assertFalse((folded.browse.value.rows[0] as BrowseRow.Dir).expanded)
    }

    @Test
    fun `initial sort orders the first browse rendering`() = runTest {
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(
                success = true,
                entries = listOf(dir("src"), file("a.txt"), file("b.txt")),
            )
        }
        val viewModel = buildViewModel(
            gateway,
            initialSort = DirectorySort(DirectorySortField.NAME, DirectorySortDirection.DESC),
        )
        viewModel.start()
        advanceUntilIdle()

        assertEquals(listOf("s1", "src", "b.txt", "a.txt"), viewModel.browse.value.rows.map { rowName(it) })
    }

    // ------------------------------------------------------------ download --

    @Test
    fun `downloadFile fetches bytes and exposes a ready payload`() = runTest {
        val bytes = byteArrayOf(1, 2, 3, 4)
        val gateway = FakeFilesGateway().apply {
            readFiles["src/app.ts"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(bytes),
            )
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.downloadFile("src/app.ts", "app.ts")
        advanceUntilIdle()

        assertEquals(listOf("src/app.ts"), gateway.readFileCalls)
        val ready = assertNotNull(viewModel.downloads.value.ready)
        assertEquals("app.ts", ready.fileName)
        assertEquals(FileDownloads.FALLBACK_MIME, ready.mimeType)
        assertTrue(ready.bytes.contentEquals(bytes))
        assertNull(viewModel.downloads.value.error)
    }

    @Test
    fun `download is single-flight while one payload is pending`() = runTest {
        val gateway = FakeFilesGateway().apply {
            readFiles["a.txt"] = FileReadResponse(success = true, content = Base64.getEncoder().encodeToString(byteArrayOf(1)))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.downloadFile("a.txt", "a.txt")
        advanceUntilIdle()
        // ready payload still unconsumed: a second request must not start.
        viewModel.downloadFile("b.txt", "b.txt")
        advanceUntilIdle()

        assertEquals(listOf("a.txt"), gateway.readFileCalls)
        assertNotNull(viewModel.downloads.value.ready)

        viewModel.consumeReadyDownload()
        assertEquals(null, viewModel.downloads.value.ready)
        viewModel.downloadFile("b.txt", "b.txt")
        advanceUntilIdle()
        assertEquals(listOf("a.txt", "b.txt"), gateway.readFileCalls)
    }

    @Test
    fun `download failure surfaces the error detail or the default`() = runTest {
        val gateway = FakeFilesGateway().apply {
            readFiles["boom.txt"] = FileReadResponse(success = false, error = "too large")
            readFiles["mum.txt"] = FileReadResponse(success = false)
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.downloadFile("boom.txt", "boom.txt")
        advanceUntilIdle()
        assertEquals("too large", viewModel.downloads.value.error)

        viewModel.clearDownloadError()
        assertNull(viewModel.downloads.value.error)

        viewModel.downloadFile("mum.txt", "mum.txt")
        advanceUntilIdle()
        assertEquals("Failed to download file.", viewModel.downloads.value.error)
    }

    // --------------------------------------------------------- workspace path --

    @Test
    fun `workspace path follows the session summary metadata`() = runTest {
        val sessions = MutableStateFlow(
            listOf(
                SessionSummary(id = "other", active = false, metadata = SessionSummaryMetadata(path = "/elsewhere")),
                SessionSummary(id = "s1", active = true, metadata = SessionSummaryMetadata(path = "/work/repo")),
            ),
        )
        val viewModel = buildViewModel(FakeFilesGateway(), sessions = sessions)
        viewModel.start()
        advanceUntilIdle()
        assertEquals("/work/repo", viewModel.workspacePath.value)

        sessions.value = listOf(
            SessionSummary(id = "s1", active = true, metadata = SessionSummaryMetadata(path = "/moved")),
        )
        advanceUntilIdle()
        assertEquals("/moved", viewModel.workspacePath.value)
    }

    @Test
    fun `missing session summary leaves the workspace path null`() = runTest {
        val viewModel = buildViewModel(
            FakeFilesGateway(),
            sessions = MutableStateFlow(listOf(SessionSummary(id = "other", active = false))),
        )
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.workspacePath.value)
    }

    @Test
    fun `R3-11 restoring expanded directories throttles concurrent listDirectory calls to at most 3`() = runTest {
        val active = java.util.concurrent.atomic.AtomicInteger(0)
        val peak = java.util.concurrent.atomic.AtomicInteger(0)
        val gates = mutableListOf<kotlinx.coroutines.CompletableDeferred<Unit>>()
        val throttledGateway = object : FilesGateway {
            override suspend fun gitStatus(sessionId: String) = GitCommandResponse(success = true, stdout = "")
            override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean) = GitCommandResponse(success = true, stdout = "")
            override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?) = GitCommandResponse(success = true, stdout = "")
            override suspend fun readFile(sessionId: String, path: String) = FileReadResponse(success = false, error = "unused")
            override suspend fun searchFiles(sessionId: String, query: String, limit: Int) =
                FileSearchResponse(success = true, files = emptyList())
            override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse {
                if (path != null) {
                    val now = active.incrementAndGet()
                    peak.accumulateAndGet(now, ::maxOf)
                    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
                    synchronized(gates) { gates += gate }
                    gate.await()
                    active.decrementAndGet()
                }
                return ListDirectoryResponse(success = true, entries = emptyList())
            }
        }
        val restoredPaths = (1..8).map { "dir-$it" }.toSet() + ""
        val viewModel = FilesViewModel(
            sessionId = "s1",
            gateway = throttledGateway,
            scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
            expandedSource = MutableStateFlow(restoredPaths),
        )
        viewModel.start()
        runCurrent()
        // At most 3 restored directories may be in flight simultaneously.
        assertEquals(3, peak.get())
        while (true) {
            val batch = synchronized(gates) { gates.toList().also { gates.clear() } }
            if (batch.isEmpty()) break
            batch.forEach { it.complete(Unit) }
            runCurrent()
        }
        advanceUntilIdle()
        assertTrue(peak.get() <= 3, "peak concurrent listDirectory calls must be <= 3, was ${peak.get()}")
    }

    // --------------------------------------------- entering the page again --

    /**
     * Web: the files route's queries remount on every entry into the page, and
     * a remount refetches with the cached data in hand — so the list is read
     * again while the rows it had stay on screen (no skeleton, no cleared list).
     */
    @Test
    fun `entering the page again refreshes the changes list without taking it down`() = runTest {
        val gateway = FakeFilesGateway().apply { statusResult = GitCommandResponse(success = true, stdout = porcelain) }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()
        val first = assertNotNull(viewModel.changes.value.status)
        assertEquals(1, gateway.statusCalls.size)

        gateway.statusResult = GitCommandResponse(success = true, stdout = "# branch.head release")
        gateway.statusGate = CompletableDeferred()
        viewModel.start()
        runCurrent()

        // Read again, and the answer is not in yet: what was shown is still shown.
        assertEquals(2, gateway.statusCalls.size)
        val during = viewModel.changes.value
        assertFalse(during.loading)
        assertEquals(first, during.status)

        gateway.statusGate?.complete(Unit)
        advanceUntilIdle()
        assertEquals("release", viewModel.changes.value.status?.branch)
        assertFalse(viewModel.changes.value.loading)
    }

    @Test
    fun `a background re-read that fails keeps the rows and says so beside them`() = runTest {
        val gateway = FakeFilesGateway().apply { statusResult = GitCommandResponse(success = true, stdout = porcelain) }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()
        val first = assertNotNull(viewModel.changes.value.status)

        gateway.statusResult = GitCommandResponse(success = false, error = "Session path not available")
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.changes.value
        assertEquals(first, state.status)
        assertEquals("Git status unavailable: Session path not available", state.error)
        assertFalse(state.loading)
    }

    @Test
    fun `entering the page again re-lists the open folders and keeps the tree as it was`() = runTest {
        val gateway = FakeFilesGateway().apply {
            directories[null] = ListDirectoryResponse(success = true, entries = listOf(dir("docs"), dir("src")))
            directories["src"] = ListDirectoryResponse(success = true, entries = listOf(file("app.ts", size = 10)))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.setTab(FilesTab.DIRECTORIES)
        viewModel.start()
        advanceUntilIdle()
        viewModel.toggleDirectory("src")
        advanceUntilIdle()
        val before = viewModel.browse.value.rows
        assertEquals(listOf("s1", "docs", "src", "app.ts"), before.map { rowName(it) })
        val listedOnce = gateway.listDirectoryCalls.toList()

        gateway.directoryGate = CompletableDeferred()
        viewModel.start()
        runCurrent()

        // The folders that are open are read again…
        assertEquals(listedOnce + listOf(null, "src"), gateway.listDirectoryCalls)
        // …and nothing of the tree moves meanwhile: no loading row, no re-measure.
        assertEquals(before, viewModel.browse.value.rows)

        gateway.directoryGate?.complete(Unit)
        advanceUntilIdle()
        assertEquals(before, viewModel.browse.value.rows)
        assertEquals(listedOnce + listOf(null, "src"), gateway.listDirectoryCalls)
    }

    @Test
    fun `entering the page again on another tab refreshes that tab only`() = runTest {
        val gateway = FakeFilesGateway().apply {
            statusResult = GitCommandResponse(success = true, stdout = porcelain)
            directories[null] = ListDirectoryResponse(success = true, entries = listOf(dir("src")))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()
        viewModel.setTab(FilesTab.DIRECTORIES)
        advanceUntilIdle()
        assertEquals(listOf<String?>(null), gateway.listDirectoryCalls)

        viewModel.start()
        advanceUntilIdle()

        // The tab that shows is the one read again; the changes list is left alone.
        assertEquals(listOf<String?>(null, null), gateway.listDirectoryCalls)
        assertEquals(1, gateway.statusCalls.size)
    }
}
