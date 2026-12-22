@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.files

import android.app.Application
import app.hapi.protocol.wire.FileReadResponse
import java.io.IOException
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A failed persistence action must neither fail the queue's drain coroutine —
 * it runs in the ViewModel scopes, which have no `CoroutineExceptionHandler`,
 * so an escaping exception kills the process — nor drop the writes queued
 * behind it. Pinned at the queue itself and at both ViewModels' `runOrdered`
 * call sites (the pending-download request write).
 *
 * Robolectric only because the queue reports an unhandled failure through
 * `android.util.Log`.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class OrderedWriteQueueTest {

    /**
     * Shaped like the production holders' scope ([SupervisorJob], no handler
     * beyond this net) so that whatever the drain coroutine throws is caught
     * here instead of crashing the test process.
     */
    private class ViewModelLikeScope(testScheduler: TestCoroutineScheduler) {
        val escaped = CompletableDeferred<Throwable>()
        val scope = CoroutineScope(
            SupervisorJob() + StandardTestDispatcher(testScheduler) +
                CoroutineExceptionHandler { _, t -> escaped.complete(t) },
        )
    }

    private fun TestScope.viewModelLikeScope() = ViewModelLikeScope(testScheduler)

    // --------------------------------------------------------------- queue --

    @Test
    fun `a failing ordered action neither fails the drain coroutine nor drops the writes behind it`() = runTest {
        val holder = viewModelLikeScope()
        val queue = OrderedWriteQueue(holder.scope)
        val writes = mutableListOf<String>()

        val seen = runCatching {
            queue.runOrdered {
                writes += "request"
                throw IOException("disk full")
            }
        }.exceptionOrNull()
        // The caller still owns its failure …
        assertIs<IOException>(seen)

        queue.runOrdered { writes += "marker" }
        advanceUntilIdle()
        // … the write queued behind it still lands in order …
        assertEquals(listOf("request", "marker"), writes)
        // … and the same failure does not also fail the drain coroutine
        // (a plain `launch` in the ViewModel scope: process death in production).
        assertNull(
            withTimeoutOrNull(1_000) { holder.escaped.await() },
            "the action's exception escaped the drain coroutine",
        )
        holder.scope.cancel()
    }

    @Test
    fun `a failing enqueued action without its own handling does not fail the drain coroutine`() = runTest {
        val holder = viewModelLikeScope()
        val queue = OrderedWriteQueue(holder.scope)
        var laterRan = false

        queue.enqueue { throw IOException("disk full") }
        queue.enqueue { laterRan = true }
        advanceUntilIdle()

        assertTrue(laterRan, "a failed action must not drop the actions queued behind it")
        assertNull(
            withTimeoutOrNull(1_000) { holder.escaped.await() },
            "the action's exception escaped the drain coroutine",
        )
        holder.scope.cancel()
    }

    // ----------------------------------------------------- FilesViewModel --

    @Test
    fun `FilesViewModel a failed request write does not escape into the scope and later writes still land`() = runTest {
        val holder = viewModelLikeScope()
        val persisted = mutableListOf<PendingDownloadRequest?>()
        val gateway = FakeFilesGateway().apply {
            readFiles["notes.md"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(byteArrayOf(1, 2, 3)),
            )
        }
        val viewModel = FilesViewModel(
            sessionId = "s1",
            gateway = gateway,
            scope = holder.scope,
            onPendingDownloadChanged = { request ->
                // The request write (before the picker) hits a full disk; the
                // picker-outstanding marker written after it does not.
                if (request != null && !request.pickerLaunched) throw IOException("disk full")
                persisted += request
            },
        )
        viewModel.start()
        advanceUntilIdle()
        viewModel.downloadFile("notes.md", "notes.md")
        advanceUntilIdle()

        // The in-memory download survives the failed request write …
        val ready = assertNotNull(viewModel.downloads.value.ready)
        // … and the marker queued behind it still reaches persistence.
        viewModel.markPickerLaunched(ready)
        advanceUntilIdle()
        assertEquals(
            listOf<PendingDownloadRequest?>(PendingDownloadRequest("notes.md", "notes.md", pickerLaunched = true)),
            persisted,
        )
        assertNull(
            withTimeoutOrNull(1_000) { holder.escaped.await() },
            "the persistence failure leaked into the ViewModel scope",
        )
        holder.scope.cancel()
    }

    // ------------------------------------------------ FileViewerViewModel --

    @Test
    fun `FileViewerViewModel a failed request write does not escape into the scope and later writes still land`() = runTest {
        val holder = viewModelLikeScope()
        val persisted = mutableListOf<PendingDownloadRequest?>()
        val gateway = FakeFilesGateway().apply {
            readFiles["docs/a.md"] = FileReadResponse(
                success = true,
                content = Base64.getEncoder().encodeToString(byteArrayOf(1, 2, 3)),
            )
        }
        val viewModel = FileViewerViewModel(
            sessionId = "s1",
            path = "docs/a.md",
            initialStaged = null,
            initialMode = ViewerMode.FILE,
            focusLine = null,
            gateway = gateway,
            scope = holder.scope,
            onPendingDownloadChanged = { request ->
                if (request != null && !request.pickerLaunched) throw IOException("disk full")
                persisted += request
            },
        )
        viewModel.start()
        advanceUntilIdle()
        viewModel.requestDownload()
        advanceUntilIdle()

        val ready = assertNotNull(viewModel.download.value.ready)
        viewModel.markPickerLaunched(ready)
        advanceUntilIdle()
        assertEquals(
            listOf<PendingDownloadRequest?>(PendingDownloadRequest("docs/a.md", "a.md", pickerLaunched = true)),
            persisted,
        )
        assertNull(
            withTimeoutOrNull(1_000) { holder.escaped.await() },
            "the persistence failure leaked into the ViewModel scope",
        )
        holder.scope.cancel()
    }
}
