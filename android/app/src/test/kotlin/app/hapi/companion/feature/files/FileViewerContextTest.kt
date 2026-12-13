@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.markdown.MarkdownFileAssets
import app.hapi.protocol.wire.DirectoryEntry
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * Web-parity behavior of the viewer's entry semantics and preview context:
 * - FILE-mode entries (directory browse / search / chat citation, web
 *   `isPureBrowseFileSearch`) never send the Git diff request;
 * - switching to the Diff tab mounts it; a failed diff keeps its reason
 *   while auto-falling back to FILE;
 * - the HTML preview document is prepared through the restricted asset
 *   inliner once the content lands;
 * - markdown relative links resolve against the file's directory and local
 *   images load as data URLs with the type/size gate.
 */
class FileViewerContextTest {

    private class RecordingGateway(
        private val files: Map<String, String> = emptyMap(),
        private val directories: Map<String, List<DirectoryEntry>> = emptyMap(),
        private val diffResponse: GitCommandResponse = GitCommandResponse(success = true, stdout = ""),
    ) : FilesGateway {
        val diffCalls = mutableListOf<String>()
        val readCalls = mutableListOf<String>()
        val listCalls = mutableListOf<String?>()

        override suspend fun gitStatus(sessionId: String) = GitCommandResponse(success = true, stdout = "")
        override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean) = GitCommandResponse(success = true, stdout = "")
        override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?): GitCommandResponse {
            diffCalls += path
            return diffResponse
        }

        override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
            readCalls += path
            val text = files[path] ?: return FileReadResponse(success = false, error = "missing")
            return FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(text.toByteArray(Charsets.UTF_8)),
                size = text.length.toLong(),
                modified = 1L,
            )
        }

        override suspend fun searchFiles(sessionId: String, query: String, limit: Int) =
            FileSearchResponse(success = true, files = emptyList())

        override suspend fun listDirectory(sessionId: String, path: String?): ListDirectoryResponse {
            listCalls += path
            return ListDirectoryResponse(success = true, entries = directories[path].orEmpty())
        }
    }

    private fun TestScope.buildViewModel(
        gateway: FilesGateway,
        path: String,
        mode: ViewerMode?,
        workspacePath: String? = null,
    ): Pair<FileViewerViewModel, CoroutineScope> {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        return FileViewerViewModel(
            sessionId = "s1",
            path = path,
            initialStaged = null,
            initialMode = mode,
            focusLine = null,
            gateway = gateway,
            scope = scope,
            workspacePath = workspacePath,
            computeDispatcher = dispatcher,
        ) to scope
    }

    // ── browse origin: no Git request in FILE mode ──────────────────────────

    @Test
    fun `file mode entry never requests the diff`() = runTest {
        val gateway = RecordingGateway(files = mapOf("docs/readme.md" to "# hi"))
        val (vm, scope) = buildViewModel(gateway, path = "docs/readme.md", mode = ViewerMode.FILE)

        vm.start()
        advanceUntilIdle()

        assertTrue(gateway.diffCalls.isEmpty())
        assertEquals(listOf("docs/readme.md"), gateway.readCalls)
        assertEquals(ViewerMode.FILE, vm.state.value.mode)

        scope.cancel()
    }

    @Test
    fun `switching to the diff tab mounts the query`() = runTest {
        val gateway = RecordingGateway(files = mapOf("docs/readme.md" to "# hi"))
        val (vm, scope) = buildViewModel(gateway, path = "docs/readme.md", mode = ViewerMode.FILE)

        vm.start()
        advanceUntilIdle()
        assertTrue(gateway.diffCalls.isEmpty())

        vm.setMode(ViewerMode.DIFF)
        advanceUntilIdle()
        assertEquals(listOf("docs/readme.md"), gateway.diffCalls)

        scope.cancel()
    }

    @Test
    fun `diff mode entry still requests the diff immediately`() = runTest {
        val gateway = RecordingGateway(files = mapOf("src/app.ts" to "let x = 1\n"))
        val (vm, scope) = buildViewModel(gateway, path = "src/app.ts", mode = ViewerMode.DIFF)

        vm.start()
        advanceUntilIdle()

        assertEquals(listOf("src/app.ts"), gateway.diffCalls)
        assertEquals(ViewerMode.DIFF, vm.state.value.mode)

        scope.cancel()
    }

    @Test
    fun `refresh in file mode does not resurrect the diff request`() = runTest {
        val gateway = RecordingGateway(files = mapOf("docs/readme.md" to "# hi"))
        val (vm, scope) = buildViewModel(gateway, path = "docs/readme.md", mode = ViewerMode.FILE)

        vm.start()
        advanceUntilIdle()
        vm.refresh()
        advanceUntilIdle()

        assertTrue(gateway.diffCalls.isEmpty())
        // The file content was fetched twice (initial + refresh), like the web.
        assertEquals(2, gateway.readFilesCount())

        scope.cancel()
    }

    private fun RecordingGateway.readFilesCount(): Int = readCalls.count { it == "docs/readme.md" }

    @Test
    fun `failed diff keeps its reason while falling back to file mode`() = runTest {
        val gateway = RecordingGateway(
            files = mapOf("src/app.ts" to "let x = 1\n"),
            diffResponse = GitCommandResponse(success = false, error = "not a git repo"),
        )
        val (vm, scope) = buildViewModel(gateway, path = "src/app.ts", mode = null)

        vm.start()
        advanceUntilIdle()

        // Auto-fallback to FILE with the failure retained (web keeps the
        // expandable diff error while showing the content).
        assertEquals(ViewerMode.FILE, vm.state.value.mode)
        val failure = assertIs<DiffUiState.Failed>(vm.state.value.diff)
        assertEquals("not a git repo", failure.message)
        val content = assertIs<FileContentUiState.Text>(vm.state.value.content)
        assertTrue(content.text.isNotEmpty())

        scope.cancel()
    }

    // ── html preview document ───────────────────────────────────────────────

    @Test
    fun `html content prepares the inlined document`() = runTest {
        val gateway = RecordingGateway(
            files = mapOf(
                "index.html" to """<head><link rel="stylesheet" href="style.css"></head><body><p>Hi</p></body>""",
                "style.css" to "body { color: red; }",
            ),
            directories = mapOf("" to listOf(DirectoryEntry("index.html", "file"), DirectoryEntry("style.css", "file"))),
        )
        val (vm, scope) = buildViewModel(gateway, path = "index.html", mode = ViewerMode.FILE)

        vm.start()
        advanceUntilIdle()

        val document = assertIs<FileViewerViewModel.HtmlPreviewUiState.Ready>(vm.htmlDocument.value).document
        assertTrue(document.contains("<style>"))
        assertTrue(document.contains("body { color: red; }"))
        assertTrue(!document.contains("""href="style.css""""))

        scope.cancel()
    }

    @Test
    fun `toggling preview off stops the document and on reloads it`() = runTest {
        val gateway = RecordingGateway(
            files = mapOf("index.html" to "<p>Hi</p>"),
            directories = mapOf("" to listOf(DirectoryEntry("index.html", "file"))),
        )
        val (vm, scope) = buildViewModel(gateway, path = "index.html", mode = ViewerMode.FILE)

        vm.start()
        advanceUntilIdle()
        assertIs<FileViewerViewModel.HtmlPreviewUiState.Ready>(vm.htmlDocument.value)

        vm.setHtmlPreview(false)
        assertEquals(FileViewerViewModel.HtmlPreviewUiState.Inactive, vm.htmlDocument.value)

        vm.setHtmlPreview(true)
        advanceUntilIdle()
        assertIs<FileViewerViewModel.HtmlPreviewUiState.Ready>(vm.htmlDocument.value)

        scope.cancel()
    }

    // ── markdown file context ───────────────────────────────────────────────

    @Test
    fun `markdown links resolve against the file directory with workspace containment`() = runTest {
        val (vm, scope) = buildViewModel(
            RecordingGateway(files = mapOf("docs/readme.md" to "# hi")),
            path = "docs/readme.md",
            mode = ViewerMode.FILE,
            workspacePath = "/work/proj",
        )

        assertEquals(MarkdownFileAssets.Target.Local("docs/api.md"), vm.markdownLinkTarget("api.md"))
        assertEquals(MarkdownFileAssets.Target.Local("docs/guide/intro.md"), vm.markdownLinkTarget("guide/intro.md"))
        assertEquals(MarkdownFileAssets.Target.Anchor("#top"), vm.markdownLinkTarget("#top"))
        assertEquals(
            MarkdownFileAssets.Target.Remote("https://example.com/x.md"),
            vm.markdownLinkTarget("https://example.com/x.md"),
        )
        // Out-of-tree absolute target stays inert without workspace metadata.
        assertEquals(MarkdownFileAssets.Target.Inert("/etc/passwd"), vm.markdownLinkTarget("/etc/passwd"))

        scope.cancel()
    }

    @Test
    fun `markdown images load as data urls with the size gate`() = runTest {
        val png = "iVBORw0KGgo=" // decodable, non-empty
        val readCalls = mutableListOf<String>()
        val gateway = object : FilesGateway {
            override suspend fun gitStatus(sessionId: String) = GitCommandResponse(success = true)
            override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean) = GitCommandResponse(success = true)
            override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?) = GitCommandResponse(success = true)
            override suspend fun searchFiles(sessionId: String, query: String, limit: Int) = FileSearchResponse(success = true)
            override suspend fun listDirectory(sessionId: String, path: String?) = ListDirectoryResponse(
                success = true,
                entries = if (path == "docs") listOf(DirectoryEntry("shot.png", "file")) else emptyList(),
            )

            override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
                readCalls += path
                return if (path == "docs/shot.png") {
                    FileReadResponse(success = true, content = png, size = png.length.toLong())
                } else {
                    FileReadResponse(success = false, error = "missing")
                }
            }
        }
        val (vm, scope) = buildViewModel(gateway, path = "docs/readme.md", mode = ViewerMode.FILE)

        val dataUrl = vm.markdownImageDataUrl("shot.png")
        assertNotNull(dataUrl)
        assertTrue(dataUrl.startsWith("data:image/png;base64,$png"))
        assertEquals(listOf("docs/shot.png"), readCalls)

        // Non-image local target: null (the caller keeps its routing).
        assertNull(vm.markdownImageDataUrl("readme.md"))
        // Missing file: null.
        assertNull(vm.markdownImageDataUrl("nope.png"))
        // Remote target: null.
        assertNull(vm.markdownImageDataUrl("https://cdn.example.com/x.png"))

        scope.cancel()
    }

    @Test
    fun `oversize reported size refuses the data url`() = runTest {
        val png = "iVBORw0KGgo="
        val gateway = reportingRead(content = png, size = MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES + 1)
        val (vm, scope) = buildViewModel(gateway, path = "docs/readme.md", mode = ViewerMode.FILE)

        // The reported size alone (past the 10 MiB cap) refuses without
        // trusting the payload.
        assertNull(vm.markdownImageDataUrl("shot.png"))

        scope.cancel()
    }

    @Test
    fun `under-reported size with an oversized payload still refuses`() = runTest {
        // The hub says 1 byte but the payload decodes past the cap.
        val oversized = Base64.getEncoder().encodeToString(
            ByteArray(MarkdownFileAssets.MAX_MARKDOWN_IMAGE_BYTES.toInt() + 1) { 'x'.code.toByte() },
        )
        val gateway = reportingRead(content = oversized, size = 1)
        val (vm, scope) = buildViewModel(gateway, path = "docs/readme.md", mode = ViewerMode.FILE)

        assertNull(vm.markdownImageDataUrl("shot.png"))

        scope.cancel()
    }

    /** Gateway whose readFile always answers [content]/[size] (success). */
    private fun reportingRead(content: String, size: Long): FilesGateway = object : FilesGateway {
        override suspend fun gitStatus(sessionId: String) = GitCommandResponse(success = true)
        override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean) = GitCommandResponse(success = true)
        override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?) = GitCommandResponse(success = true)
        override suspend fun searchFiles(sessionId: String, query: String, limit: Int) = FileSearchResponse(success = true)
        override suspend fun listDirectory(sessionId: String, path: String?) = ListDirectoryResponse(
            success = true,
            entries = if (path == "docs") listOf(DirectoryEntry("shot.png", "file")) else emptyList(),
        )

        override suspend fun readFile(sessionId: String, path: String): FileReadResponse =
            FileReadResponse(success = true, content = content, size = size)
    }
}
