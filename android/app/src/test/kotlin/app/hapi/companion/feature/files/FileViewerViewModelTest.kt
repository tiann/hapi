@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.GitCommandResponse
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

class FileViewerViewModelTest {

    private fun TestScope.buildViewModel(
        gateway: FilesGateway,
        path: String = "src/app.ts",
        staged: Boolean? = null,
        mode: ViewerMode? = null,
        line: Int? = null,
        markdownPreviewSource: Flow<Boolean> = emptyFlow(),
        onMarkdownPreviewChanged: suspend (Boolean) -> Unit = {},
        pendingDownloadSource: Flow<PendingDownloadRequest?> = MutableStateFlow(null),
        onPendingDownloadChanged: suspend (PendingDownloadRequest?) -> Unit = {},
    ): FileViewerViewModel = FileViewerViewModel(
        sessionId = "s1",
        path = path,
        initialStaged = staged,
        initialMode = mode,
        focusLine = line,
        gateway = gateway,
        scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
        markdownPreviewSource = markdownPreviewSource,
        onMarkdownPreviewChanged = onMarkdownPreviewChanged,
        pendingDownloadSource = pendingDownloadSource,
        onPendingDownloadChanged = onPendingDownloadChanged,
    )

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
        // The diff still loaded, so the user can flip to it.
        assertIs<DiffUiState.Ready>(viewModel.state.value.diff)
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
        // The VM seam takes preview values; Navigation flips the Source pref.
        val previewSource = MutableStateFlow(true)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"))
        }
        val viewModel = buildViewModel(gateway, path = "README.md", markdownPreviewSource = previewSource)
        viewModel.start()
        advanceUntilIdle()
        assertTrue(viewModel.state.value.markdownPreview)

        // A persisted Source choice applies while the user hasn't toggled.
        previewSource.value = false
        advanceUntilIdle()
        assertEquals(false, viewModel.state.value.markdownPreview)

        // First user tap wins; later source emissions are ignored. Both steps
        // must genuinely emit (MutableStateFlow conflates equal values).
        viewModel.setMarkdownPreview(true)
        advanceUntilIdle()
        previewSource.value = true
        advanceUntilIdle()
        previewSource.value = false
        advanceUntilIdle()
        assertTrue(viewModel.state.value.markdownPreview)
    }

    @Test
    fun `setMarkdownPreview persists every explicit tap via the hook`() = runTest {
        val persisted = mutableListOf<Boolean>()
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"))
        }
        val viewModel = buildViewModel(gateway, path = "README.md", onMarkdownPreviewChanged = { persisted += it })
        viewModel.start()
        advanceUntilIdle()
        assertTrue(persisted.isEmpty())

        viewModel.setMarkdownPreview(false)
        advanceUntilIdle()
        assertEquals(listOf(false), persisted)

        // A same-value tap writes again, like the files-screen sort: the value
        // on screen may be the temporary default rather than the stored
        // preference, and the override already blocks the stored one.
        viewModel.setMarkdownPreview(false)
        advanceUntilIdle()
        assertEquals(listOf(false, false), persisted)

        viewModel.setMarkdownPreview(true)
        advanceUntilIdle()
        assertEquals(listOf(false, false, true), persisted)
    }

    @Test
    fun `explicitly selecting the temporary default preview persists it over the stored preference`() = runTest {
        // Before markdownPreviewSource emits the viewer shows the web default
        // (preview); the stored preference is Source. Tapping the already
        // highlighted Preview chip must still be persisted: the override
        // already blocks the stored value, so a skipped write would bring the
        // old preference back on reopen (independent review finding; twin of
        // the files-screen sort fix).
        val stored = MutableStateFlow<Boolean?>(null)
        val persisted = mutableListOf<Boolean>()
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"))
        }
        val viewModel = buildViewModel(
            gateway,
            path = "README.md",
            markdownPreviewSource = stored.filterNotNull(),
            onMarkdownPreviewChanged = { persisted += it },
        )
        viewModel.start()
        advanceUntilIdle()
        assertTrue(viewModel.state.value.markdownPreview)

        viewModel.setMarkdownPreview(true)
        advanceUntilIdle()
        assertEquals(listOf(true), persisted)

        // The delayed stored value arrives afterwards and must not win.
        stored.value = false
        advanceUntilIdle()
        assertTrue(viewModel.state.value.markdownPreview)
    }

    @Test
    fun `rapid preview toggles reach persistence in interaction order`() = runTest {
        // Each toggle used to launch an independent coroutine; the first write
        // could suspend and let a later choice land first, so an older choice
        // became the persisted one (review Minor, same guarantee as the
        // files-screen expand/sort writes). Writes now go through one ordered queue.
        val persisted = mutableListOf<Boolean>()
        val firstWriteStarted = CompletableDeferred<Unit>()
        val releaseFirstWrite = CompletableDeferred<Unit>()
        var writes = 0
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("# Title"))
        }
        val viewModel = buildViewModel(
            gateway,
            path = "README.md",
            onMarkdownPreviewChanged = { choice ->
                writes++
                if (writes == 1) {
                    firstWriteStarted.complete(Unit)
                    releaseFirstWrite.await()
                }
                persisted += choice
            },
        )
        viewModel.start()
        advanceUntilIdle()

        viewModel.setMarkdownPreview(false) // source
        // Let the first (suspending) write actually start before the second.
        firstWriteStarted.await()
        viewModel.setMarkdownPreview(true) // back to preview
        advanceUntilIdle()

        // The second write is queued behind the suspended first one, not ahead.
        assertEquals(emptyList<Boolean>(), persisted)

        releaseFirstWrite.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf(false, true), persisted)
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
        assertEquals(1, gateway.readFileCalls.size) // the initial content read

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
    fun `a pending download survives process recreation and resumes its fetch`() = runTest {
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        val bytes = byteArrayOf(4, 5, 6)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(bytes),
            )
        }

        val first = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )
        first.start()
        advanceUntilIdle()
        assertTrue(first.isDownloadable())
        first.requestDownload()
        advanceUntilIdle()
        assertNotNull(first.download.value.ready)
        assertEquals(PendingDownloadRequest("src/app.ts", "app.ts"), persisted.value)
        // The picker opens for the payload before the process dies: only a
        // request carrying that marker is resumed by the recreated process
        // (one whose picker never opened is a leftover and is dropped).
        first.markPickerLaunched(first.download.value.ready!!)
        advanceUntilIdle()
        assertEquals(PendingDownloadRequest("src/app.ts", "app.ts", pickerLaunched = true), persisted.value)

        val second = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )
        second.start()
        advanceUntilIdle()
        val ready = assertNotNull(second.download.value.ready)
        assertEquals("app.ts", ready.fileName)
        assertTrue(ready.bytes.contentEquals(bytes))
        assertEquals(List(4) { "src/app.ts" }, gateway.readFileCalls)

        second.consumeReadyDownload()
        advanceUntilIdle()
        assertNull(persisted.value)
    }

    @Test
    fun `markPickerLaunched persists the picker-outstanding marker for the ready payload`() = runTest {
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        val gateway = FakeFilesGateway().apply {
            readFiles["src/app.ts"] = FileReadResponse(success = true, content = b64("x"))
        }
        val viewModel = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )
        viewModel.start()
        advanceUntilIdle()
        viewModel.requestDownload()
        advanceUntilIdle()

        viewModel.markPickerLaunched(assertNotNull(viewModel.download.value.ready))
        advanceUntilIdle()

        // The marker rides the same ordered queue as the request write.
        assertEquals(PendingDownloadRequest("src/app.ts", "app.ts", pickerLaunched = true), persisted.value)
    }

    @Test
    fun `a reported download failure clears the persisted request without looping`() = runTest {
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("x"))
            readFiles["src/app.ts"] = FileReadResponse(success = false, error = "boom")
        }
        val viewModel = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )
        viewModel.start()
        advanceUntilIdle()

        viewModel.requestDownload()
        advanceUntilIdle()

        assertEquals("boom", viewModel.download.value.error)
        assertNull(persisted.value)
        val readsAfterFailure = gateway.readFileCalls.size
        advanceUntilIdle()
        assertEquals(readsAfterFailure, gateway.readFileCalls.size)
    }

    @Test
    fun `cancelling before delayed recovery emits suppresses resume and clears persisted request`() = runTest {
        val persisted = MutableSharedFlow<PendingDownloadRequest?>(replay = 0)
        val written = mutableListOf<PendingDownloadRequest?>()
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFileResult = FileReadResponse(success = true, content = b64("x"))
        }
        val viewModel = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { written += it },
        )
        viewModel.start()
        viewModel.cancelPendingDownload()
        advanceUntilIdle()

        val readsBeforeEmit = gateway.readFileCalls.size
        persisted.emit(PendingDownloadRequest("src/app.ts", "app.ts"))
        advanceUntilIdle()

        assertEquals(readsBeforeEmit, gateway.readFileCalls.size)
        assertNull(viewModel.download.value.ready)
        assertEquals(listOf<PendingDownloadRequest?>(null), written)
    }

    @Test
    fun `a leftover request whose picker never launched is dropped instead of resumed`() = runTest {
        // The user tapped download and left the viewer while the bytes were
        // still loading; the request persisted before the fetch outlived it.
        // No picker was ever opened, so the system owes no result: resuming
        // would pop the SAF picker on the next visit without any user action.
        val persisted = MutableStateFlow<PendingDownloadRequest?>(
            PendingDownloadRequest("src/app.ts", "app.ts"),
        )
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFiles["src/app.ts"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(byteArrayOf(4, 5, 6)),
            )
        }
        val viewModel = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )
        val readsBeforeStart = gateway.readFileCalls.size
        viewModel.start()
        advanceUntilIdle()

        // One read for the content, none for the leftover download.
        assertEquals(readsBeforeStart + 1, gateway.readFileCalls.size, "a leftover request must not be fetched")
        val download = viewModel.download.value
        assertFalse(download.fetching)
        assertNull(download.ready)
        assertNull(download.error)
        assertTrue(download.recoveryChecked)
        assertNull(persisted.value, "the leftover request must be cleared")
    }

    @Test
    fun `a download started before the startup check owns the persisted slot`() = runTest {
        // The persisted-request read is async; the user can act before it
        // settles. Whatever they started owns the persisted slot — their own
        // request writes or clear are in flight or done — so the startup check
        // must neither resume the stale request nor clear the slot out from
        // under the new one. Modeled by holding the read until the user's
        // download has run its whole course.
        val persisted = MutableSharedFlow<PendingDownloadRequest?>(replay = 0)
        val written = mutableListOf<PendingDownloadRequest?>()
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFiles["src/app.ts"] = FileReadResponse(success = true, content = b64("x"))
        }
        val viewModel = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { written += it },
        )
        viewModel.start()
        advanceUntilIdle()
        viewModel.requestDownload()
        advanceUntilIdle()
        viewModel.markPickerLaunched(assertNotNull(viewModel.download.value.ready))
        viewModel.consumeReadyDownload()
        advanceUntilIdle()
        val expected = listOf<PendingDownloadRequest?>(
            PendingDownloadRequest("src/app.ts", "app.ts"),
            PendingDownloadRequest("src/app.ts", "app.ts", pickerLaunched = true),
            null,
        )
        assertEquals(expected, written)

        // The startup check settles only now, reading the stale request, with
        // the screen back at idle.
        persisted.emit(PendingDownloadRequest("stale.md", "stale.md", pickerLaunched = true))
        advanceUntilIdle()

        assertEquals(expected, written, "the stale request must not be cleared over the user's own writes")
        assertEquals(List(2) { "src/app.ts" }, gateway.readFileCalls, "the stale request must not be resumed")
    }

    @Test
    fun `cancelling after the fetch returned but before the state write leaves no ready payload`() = runTest {
        // The base64 decode after `readFile` returns has no suspension point,
        // so a cancel landing in that window cannot stop the job; without a
        // guard it lands `ready` on top of the reset state and the screen
        // relaunches the picker. The cancel is issued on the job's own thread
        // right after the fetch returned, which hits the window deterministically.
        val persisted = MutableStateFlow<PendingDownloadRequest?>(null)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFiles["src/app.ts"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(ByteArray(64 * 1024)),
            )
        }
        var cancelNextRead = false
        lateinit var viewModel: FileViewerViewModel
        val cancellingGateway = object : FilesGateway by gateway {
            override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
                val response = gateway.readFile(sessionId, path)
                if (cancelNextRead) {
                    cancelNextRead = false
                    viewModel.cancelPendingDownload()
                }
                return response
            }
        }
        viewModel = buildViewModel(
            cancellingGateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )
        viewModel.start()
        advanceUntilIdle()

        cancelNextRead = true
        viewModel.requestDownload()
        advanceUntilIdle()

        val download = viewModel.download.value
        assertNull(download.ready, "a cancelled job must not leave a ready payload behind")
        assertFalse(download.fetching)
        assertNull(download.error)
        assertNull(persisted.value)
    }

    @Test
    fun `picker result arriving before startup recovery reads DataStore still recovers and clears afterward`() = runTest {
        // Cold process recreation: ActivityResultRegistry can redeliver the SAF
        // picker result before start()'s async DataStore read finishes. Clearing
        // DataStore immediately would wipe the record recovery needs.
        val persisted = MutableStateFlow<PendingDownloadRequest?>(
            PendingDownloadRequest("src/app.ts", "app.ts", pickerLaunched = true),
        )
        val readGate = CompletableDeferred<Unit>()
        val fetchGate = CompletableDeferred<Unit>()
        val bytes = byteArrayOf(5, 6, 7)
        val baseGateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFiles["src/app.ts"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(bytes),
            )
        }
        var readCount = 0
        val gatedGateway = object : FilesGateway by baseGateway {
            override suspend fun readFile(sessionId: String, path: String): FileReadResponse {
                // First read is the viewer's initial content load; second is recovery download.
                if (++readCount > 1) fetchGate.await()
                return baseGateway.readFile(sessionId, path)
            }
        }
        val viewModel = buildViewModel(
            gatedGateway,
            pendingDownloadSource = flow {
                readGate.await()
                emit(persisted.value)
            },
            onPendingDownloadChanged = { persisted.value = it },
        )

        viewModel.start()
        advanceUntilIdle()

        // Picker result arrives while the cold DataStore read is still pending.
        viewModel.markPickerResultReceived()
        advanceUntilIdle()
        assertEquals(
            PendingDownloadRequest("src/app.ts", "app.ts", pickerLaunched = true),
            persisted.value,
            "persisted request must not be cleared before startup recovery reads it",
        )

        // Startup read settles: recovery captures the request, starts the fetch,
        // and flushes the deferred clear before the fetch finishes.
        readGate.complete(Unit)
        advanceUntilIdle()
        assertTrue(viewModel.download.value.fetching)
        assertTrue(viewModel.download.value.recoveryChecked)
        assertNull(persisted.value, "deferred clear must run once startup recovery has read the request")

        // Recovery fetch finishes with the bytes waiting for the retained URI.
        fetchGate.complete(Unit)
        advanceUntilIdle()
        val ready = assertNotNull(viewModel.download.value.ready)
        assertEquals("app.ts", ready.fileName)
        assertTrue(ready.bytes.contentEquals(bytes))
        assertNull(viewModel.download.value.error)
    }

    @Test
    fun `picker result arriving before start still recovers and clears afterward`() = runTest {
        val persisted = MutableStateFlow<PendingDownloadRequest?>(
            PendingDownloadRequest("src/app.ts", "app.ts", pickerLaunched = true),
        )
        val bytes = byteArrayOf(2, 7, 1)
        val gateway = FakeFilesGateway().apply {
            diffFileResult = GitCommandResponse(success = true, stdout = "")
            readFiles["src/app.ts"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(bytes),
            )
        }
        val viewModel = buildViewModel(
            gateway,
            pendingDownloadSource = persisted,
            onPendingDownloadChanged = { persisted.value = it },
        )

        viewModel.markPickerResultReceived()
        advanceUntilIdle()
        assertNotNull(persisted.value, "clear before start() must wait for startup recovery read")

        viewModel.start()
        advanceUntilIdle()
        val ready = assertNotNull(viewModel.download.value.ready)
        assertEquals("app.ts", ready.fileName)
        assertTrue(ready.bytes.contentEquals(bytes))
        assertNull(persisted.value)
    }
}
