@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

private class FakeHtmlFilesGateway(private val htmlText: String) : FilesGateway {
    override suspend fun gitStatus(sessionId: String) = GitCommandResponse(success = false)
    override suspend fun gitDiffNumstat(sessionId: String, staged: Boolean) = GitCommandResponse(success = false)
    override suspend fun gitDiffFile(sessionId: String, path: String, staged: Boolean?) = GitCommandResponse(success = false)
    override suspend fun searchFiles(sessionId: String, query: String, limit: Int) = FileSearchResponse(success = false)
    override suspend fun listDirectory(sessionId: String, path: String?) = ListDirectoryResponse(success = false)

    override suspend fun readFile(sessionId: String, path: String): FileReadResponse =
        FileReadResponse(
            success = true,
            content = Base64.getEncoder().encodeToString(htmlText.toByteArray(Charsets.UTF_8)),
            size = htmlText.length.toLong(),
            modified = 1L,
        )
}

class FileViewerHtmlPreviewTest {

    @Test
    fun `html and htm files are marked isHtml and toggle preview state`() = runTest {
        assertTrue(FileViewerViewModel.isHtmlFile("dist/index.html"))
        assertTrue(FileViewerViewModel.isHtmlFile("page.HTM"))
        assertFalse(FileViewerViewModel.isHtmlFile("readme.md"))

        val dispatcher = StandardTestDispatcher(testScheduler)
        val vm = FileViewerViewModel(
            sessionId = "s1",
            path = "index.html",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = FakeHtmlFilesGateway("<h1>Hello</h1>"),
            scope = CoroutineScope(SupervisorJob() + dispatcher),
            computeDispatcher = dispatcher,
        )
        vm.start()
        advanceUntilIdle()

        val textState = assertIs<FileContentUiState.Text>(vm.state.value.content)
        assertTrue(textState.isHtml)
        assertTrue(vm.state.value.htmlPreview)

        vm.setHtmlPreview(false)
        assertFalse(vm.state.value.htmlPreview)
        assertEquals("<h1>Hello</h1>", textState.text)
    }
}
