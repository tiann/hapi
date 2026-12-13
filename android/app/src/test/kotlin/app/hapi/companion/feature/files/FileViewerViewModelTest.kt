@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.GitCommandResponse
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

class FileViewerViewModelTest {

    private fun TestScope.buildViewModel(
        gateway: FakeFilesGateway,
        path: String = "src/app.ts",
        staged: Boolean? = null,
        mode: ViewerMode? = null,
        line: Int? = null,
        previewChoice: FilePreviewChoice? = null,
    ): FileViewerViewModel {
        val dispatcher = StandardTestDispatcher(testScheduler)
        return FileViewerViewModel(
            sessionId = "s1",
            path = path,
            initialStaged = staged,
            initialMode = mode,
            focusLine = line,
            gateway = gateway,
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            previewChoice = previewChoice,
            computeDispatcher = dispatcher,
        )
    }

    private fun b64(text: String): String = Base64.getEncoder().encodeToString(text.toByteArray())

    private val sampleDiff = """
        diff --git a/src/app.ts b/src/app.ts
        --- a/src/app.ts
        +++ b/src/app.ts
        @@ -1,2 +1,2 @@
         keep
        -old
        +new
    """.trimIndent()

    @Test
    fun `parses the diff and stays in diff mode`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = sampleDiff)
            readFileResult = FileReadResponse(success = true, content = b64("keep\nnew\n"))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.state.value
        assertEquals(ViewerMode.DIFF, state.mode)
        val diff = assertIs<DiffUiState.Ready>(state.diff)
        assertEquals("src/app.ts", diff.files.single().displayPath)
        assertEquals(1, diff.files.single().additions)
        assertEquals(listOf<Pair<String, Boolean?>>("src/app.ts" to false), gateway.diffFileCalls)
    }

    @Test
    fun `empty diff auto-falls back to file mode`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("hello"))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.state.value
        assertEquals(ViewerMode.FILE, state.mode)
        assertEquals(DiffUiState.Empty, state.diff)
        val text = assertIs<FileContentUiState.Text>(state.content)
        assertEquals("hello", text.text)
        assertEquals("ts", text.language)
        assertEquals(false, text.isMarkdown)
    }

    @Test
    fun `failed diff auto-falls back to file mode with message kept`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = false, error = "not a repo")
            readFileResult = FileReadResponse(success = true, content = b64("x"))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        assertEquals(ViewerMode.FILE, viewModel.state.value.mode)
        assertEquals("not a repo", assertIs<DiffUiState.Failed>(viewModel.state.value.diff).message)
    }

    @Test
    fun `explicit file mode from the route disables auto behavior`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = sampleDiff)
            readFileResult = FileReadResponse(success = true, content = b64("body"))
        }
        val viewModel = buildViewModel(gateway, mode = ViewerMode.FILE, line = 12)
        viewModel.start()
        advanceUntilIdle()

        assertEquals(ViewerMode.FILE, viewModel.state.value.mode)
        assertEquals(12, viewModel.state.value.focusLine)
        // The diff query is gated: FILE mode never sends it until the user
        // switches to the Diff tab.
        assertTrue(gateway.diffFileCalls.isEmpty())
        assertIs<DiffUiState.Loading>(viewModel.state.value.diff)
    }

    @Test
    fun `staged toggle reloads the diff for the other side`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = sampleDiff)
            readFileResult = FileReadResponse(success = true, content = b64("x"))
        }
        val viewModel = buildViewModel(gateway, staged = false)
        viewModel.start()
        advanceUntilIdle()

        viewModel.setStaged(true)
        advanceUntilIdle()

        assertEquals(
            listOf<Pair<String, Boolean?>>("src/app.ts" to false, "src/app.ts" to true),
            gateway.diffFileCalls,
        )
        assertTrue(viewModel.state.value.staged)
        // Same side again is a no-op.
        viewModel.setStaged(true)
        advanceUntilIdle()
        assertEquals(2, gateway.diffFileCalls.size)
    }

    @Test
    fun `markdown files flag markdown and default to preview`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"), size = 7, modified = 123L)
        }
        val viewModel = buildViewModel(gateway, path = "README.md")
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.state.value
        assertTrue(assertIs<FileContentUiState.Text>(state.content).isMarkdown)
        assertTrue(state.markdownPreview)
        assertEquals(7L, state.sizeBytes)
        assertEquals(123L, state.modifiedAt)

        viewModel.setMarkdownPreview(false)
        assertEquals(false, viewModel.state.value.markdownPreview)
    }

    @Test
    fun `markdown source applies the persisted choice until the user toggles`() = runTest {
        val choice = RecordingPreviewChoice()
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"))
        }
        val viewModel = buildViewModel(gateway, path = "README.md", previewChoice = choice)
        viewModel.start()
        advanceUntilIdle()
        assertTrue(viewModel.state.value.markdownPreview)

        // A stored Source choice applies while the user hasn't toggled.
        choice.store(true)
        advanceUntilIdle()
        assertEquals(false, viewModel.state.value.markdownPreview)

        // First user tap wins; later stored emissions are ignored. Both steps
        // must genuinely emit (MutableStateFlow conflates equal values).
        viewModel.setMarkdownPreview(true)
        advanceUntilIdle()
        choice.store(true)
        advanceUntilIdle()
        choice.store(false)
        advanceUntilIdle()
        assertTrue(viewModel.state.value.markdownPreview)
    }

    @Test
    fun `setMarkdownPreview persists via the shared choice and skips redundant writes`() = runTest {
        val choice = RecordingPreviewChoice()
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"))
        }
        val viewModel = buildViewModel(gateway, path = "README.md", previewChoice = choice)
        viewModel.start()
        advanceUntilIdle()
        assertTrue(choice.writes.isEmpty())

        viewModel.setMarkdownPreview(false)
        advanceUntilIdle()
        // The stored axis is Source: tapping the Source chip persists `true`.
        assertEquals(listOf(true), choice.writes)

        // Same-value tap changes nothing and writes nothing.
        viewModel.setMarkdownPreview(false)
        advanceUntilIdle()
        assertEquals(listOf(true), choice.writes)

        viewModel.setMarkdownPreview(true)
        advanceUntilIdle()
        assertEquals(listOf(true, false), choice.writes)
    }

    @Test
    fun `image extensions decode to image content`() = runTest {
        val bytes = byteArrayOf(1, 2, 3, 4)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(bytes),
            )
        }
        val viewModel = buildViewModel(gateway, path = "assets/logo.PNG")
        viewModel.start()
        advanceUntilIdle()

        val image = assertIs<FileContentUiState.Image>(viewModel.state.value.content)
        assertEquals("image/png", image.mimeType)
        assertTrue(bytes.contentEquals(image.bytes))
        assertEquals(ViewerMode.FILE, viewModel.state.value.mode)
    }

    @Test
    fun `NUL bytes classify as binary`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(byteArrayOf(104, 105, 0, 106)),
            )
        }
        val viewModel = buildViewModel(gateway, path = "blob.bin")
        viewModel.start()
        advanceUntilIdle()

        assertEquals(FileContentUiState.Binary, viewModel.state.value.content)
    }

    @Test
    fun `read failure surfaces its message`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = false, error = "File not found")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        assertEquals("File not found", assertIs<FileContentUiState.Failed>(viewModel.state.value.content).message)
    }

    @Test
    fun `invalid base64 classifies as binary`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = "%%%not-base64%%%")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        assertEquals(FileContentUiState.Binary, viewModel.state.value.content)
    }

    // ------------------------------------------------------------- download --

    @Test
    fun `download re-fetches bytes and exposes a ready payload`() = runTest {
        val bytes = byteArrayOf(9, 8, 7)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = sampleDiff)
            readFileResult = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(bytes),
            )
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()
        // R3-11: DIFF mode defers full-file fetch until the user switches to FILE tab.
        assertEquals(0, gateway.readFileCalls.size)

        viewModel.setMode(ViewerMode.FILE)
        advanceUntilIdle()
        assertEquals(1, gateway.readFileCalls.size) // lazy content read triggered on tab switch

        assertTrue(viewModel.isDownloadable())
        viewModel.requestDownload()
        advanceUntilIdle()

        // Bytes come from a fresh read, not the decoded UI state.
        assertEquals(listOf("src/app.ts", "src/app.ts"), gateway.readFileCalls)
        val ready = assertNotNull(viewModel.download.value.ready)
        assertEquals("app.ts", ready.fileName)
        assertEquals("application/octet-stream", ready.mimeType)
        assertTrue(ready.bytes.contentEquals(bytes))

        viewModel.consumeReadyDownload()
        assertNull(viewModel.download.value.ready)
    }

    @Test
    fun `image downloads keep their mime type`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("x"))
            readFiles["assets/shot.png"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(byteArrayOf(1, 2)),
            )
        }
        val viewModel = buildViewModel(gateway, path = "assets/shot.png")
        viewModel.start()
        advanceUntilIdle()

        viewModel.requestDownload()
        advanceUntilIdle()

        val ready = assertNotNull(viewModel.download.value.ready)
        assertEquals("image/png", ready.mimeType)
        assertEquals("shot.png", ready.fileName)
    }

    @Test
    fun `failed read surfaces the download error`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = false, error = "too large")
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        // Content failed to load: no download affordance (web canDownload).
        assertEquals(false, viewModel.isDownloadable())
        viewModel.requestDownload()
        advanceUntilIdle()

        assertEquals("too large", viewModel.download.value.error)
        viewModel.clearDownloadError()
        assertNull(viewModel.download.value.error)
    }

    @Test
    fun `download is single-flight until consumed`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("x"))
        }
        val viewModel = buildViewModel(gateway)
        viewModel.start()
        advanceUntilIdle()

        viewModel.requestDownload()
        advanceUntilIdle()
        viewModel.requestDownload() // ready pending: ignored
        advanceUntilIdle()

        assertEquals(2, gateway.readFileCalls.size)
        assertNotNull(viewModel.download.value.ready)

        viewModel.consumeReadyDownload()
        viewModel.requestDownload()
        advanceUntilIdle()
        assertEquals(3, gateway.readFileCalls.size)
    }

    @Test
    fun `R3-11 DIFF mode lazily skips readFile until switching to FILE tab`() = runTest {
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = sampleDiff)
            readFileResult = FileReadResponse(success = true, content = b64("keep\nnew\n"))
        }
        val viewModel = buildViewModel(gateway, mode = ViewerMode.DIFF)
        viewModel.start()
        advanceUntilIdle()

        assertIs<DiffUiState.Ready>(viewModel.state.value.diff)
        assertTrue(gateway.readFileCalls.isEmpty(), "readFile must not run while DIFF mode has a valid diff")

        viewModel.setMode(ViewerMode.FILE)
        advanceUntilIdle()
        assertEquals(listOf("src/app.ts"), gateway.readFileCalls)
        assertEquals("keep\nnew\n", assertIs<FileContentUiState.Text>(viewModel.state.value.content).text)

        // Switching back and forth does not re-fetch.
        viewModel.setMode(ViewerMode.DIFF)
        viewModel.setMode(ViewerMode.FILE)
        advanceUntilIdle()
        assertEquals(1, gateway.readFileCalls.size)
    }

    @Test
    fun `R3-11 binary detection inspects only the first 8192 bytes`() {
        val textPrefixWithLateNull = ByteArray(FileViewerViewModel.BINARY_SAMPLE_BYTES + 16) { 'a'.code.toByte() }
        textPrefixWithLateNull[FileViewerViewModel.BINARY_SAMPLE_BYTES + 4] = 0
        assertEquals(false, FileViewerViewModel.isBinaryBytes(textPrefixWithLateNull))

        val nullInsideSample = ByteArray(FileViewerViewModel.BINARY_SAMPLE_BYTES + 16) { 'a'.code.toByte() }
        nullInsideSample[FileViewerViewModel.BINARY_SAMPLE_BYTES - 1] = 0
        assertEquals(true, FileViewerViewModel.isBinaryBytes(nullInsideSample))
    }

    @Test
    fun `R3-11 splitSourceChunks splits large files into bounded line chunks`() {
        val source = (1..175).joinToString("\n") { "line $it" }
        val chunks = splitSourceChunks(source, linesPerChunk = 80)
        assertEquals(3, chunks.size)
        assertEquals(1 to 80, chunks[0].startLine to chunks[0].endLine)
        assertEquals(81 to 160, chunks[1].startLine to chunks[1].endLine)
        assertEquals(161 to 175, chunks[2].startLine to chunks[2].endLine)
        assertEquals("line 1", chunks[0].text.lineSequence().first())
        assertEquals("line 175", chunks[2].text.lineSequence().last())
    }
}
