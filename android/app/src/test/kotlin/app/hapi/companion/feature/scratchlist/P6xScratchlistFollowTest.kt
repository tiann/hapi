package app.hapi.companion.feature.scratchlist

import app.hapi.data.store.ScratchlistAttachmentDeleteResult
import app.hapi.data.store.ScratchlistCreateResult
import app.hapi.data.store.ScratchlistEntryOps
import app.hapi.data.store.ScratchlistMoveDirection
import app.hapi.data.store.ScratchlistSessionState
import app.hapi.data.store.ScratchlistUploadResult
import app.hapi.data.store.SessionScratchlist
import app.hapi.protocol.wire.ScratchlistAttachment
import app.hapi.protocol.wire.ScratchlistAttachmentLimits
import app.hapi.protocol.wire.ScratchlistEntry
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * P6x C — the scratchlist workbench follows a superseded session.
 *
 * The workbench hangs off one session id, so a resume/reopen/merge that hands
 * the conversation to a newer id used to strand it: the page stayed on the old
 * session, and "Send to composer" aimed at a conversation the hub had retired.
 * It now reads the same rule the files browser, the file viewer and the
 * terminal read ([app.hapi.companion.feature.files.SessionFollow], web
 * `SessionDetailRoute`'s `observedSessionRef`): **only a supersession that
 * appears while the page is open moves it**, one move is reported once, and a
 * replacement never chases a replacement.
 *
 * The move itself is the navigation layer's (its one hand-over gate also
 * dedupes the chat's report of the same transition and carries the wide
 * workspace's third column across) — so what is asserted here is exactly what
 * the page reports.
 */
class P6xScratchlistFollowTest {

    /** Minimal [SessionScratchlist]; nothing but the cached rows is read here. */
    private class FakeScratchlist : SessionScratchlist {
        private val state = MutableStateFlow(
            ScratchlistSessionState(
                entries = listOf(ScratchlistEntry(entryId = "e1", text = "note", createdAt = 1, updatedAt = 1)),
                loaded = true,
            ),
        )

        override fun state(sessionId: String): Flow<ScratchlistSessionState> = state
        override fun currentState(sessionId: String): ScratchlistSessionState = state.value
        override fun open(sessionId: String) = Unit
        override fun release(sessionId: String) = Unit
        override suspend fun refresh(sessionId: String) = Unit
        override suspend fun createEntry(
            sessionId: String,
            text: String,
            attachments: List<ScratchlistAttachment>,
        ): ScratchlistCreateResult = ScratchlistCreateResult.Failed(IllegalStateException("unused"))
        override suspend fun updateEntry(
            sessionId: String,
            entryId: String,
            text: String?,
            attachments: List<ScratchlistAttachment>?,
        ): Boolean = true
        override suspend fun deleteEntry(sessionId: String, entryId: String): Boolean = true
        override fun moveEntry(sessionId: String, entryId: String, direction: ScratchlistMoveDirection) {
            state.value = state.value.copy(
                entries = ScratchlistEntryOps.moveEntry(state.value.entries, entryId, direction),
            )
        }
        override suspend fun uploadAttachment(
            sessionId: String,
            filename: String,
            bytes: ByteArray,
            mimeType: String,
        ): ScratchlistUploadResult = ScratchlistUploadResult.Failed("unused")
        override suspend fun deleteAttachment(
            sessionId: String,
            attachmentId: String,
        ): ScratchlistAttachmentDeleteResult = ScratchlistAttachmentDeleteResult.Removed
        override suspend fun limits(sessionId: String) = ScratchlistAttachmentLimits.DEFAULT
    }

    private fun summary(id: String, supersededBy: String? = null) = SessionSummary(
        id = id,
        metadata = SessionSummaryMetadata(path = "/work", supersededBySessionId = supersededBy),
    )

    /**
     * The page's lifetime, on this test's clock: an unconfined scope over the
     * test scheduler, so the session-list collection runs the moment a row is
     * published — exactly what the ViewModel's own `Dispatchers.Default` scope
     * does on a device — and is cancelled with the page.
     */
    private fun TestScope.pageScope() = CoroutineScope(UnconfinedTestDispatcher(testScheduler) + Job())

    private fun page(
        scope: CoroutineScope,
        sessionId: String,
        sessions: MutableStateFlow<List<SessionSummary>> = MutableStateFlow(emptyList()),
    ) = ScratchlistViewModel(sessionId = sessionId, store = FakeScratchlist(), scope = scope, sessions = sessions)

    @Test
    fun `a supersession that arrives while the page is open moves it once`() = runTest {
        val page = pageScope()
        val sessions = MutableStateFlow(listOf(summary("old")))
        val viewModel = page(page, "old", sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value, "a plain row moves nothing")

        // The hub hands the conversation to a newer id.
        sessions.value = listOf(summary("old", supersededBy = "new"), summary("new"))
        advanceUntilIdle()
        assertEquals("new", viewModel.followTarget.value)

        // The same transition reported again (a second list emission, another
        // page's report, a recomposition) is not a second move.
        sessions.value = listOf(summary("old", supersededBy = "new"), summary("new"))
        advanceUntilIdle()
        assertEquals("new", viewModel.followTarget.value)
        page.cancel()
    }

    @Test
    fun `a session that was already superseded when the page opened stays put`() = runTest {
        // Opened by name, on purpose: the reader asked for this id.
        val page = pageScope()
        val sessions = MutableStateFlow(listOf(summary("old", supersededBy = "new"), summary("new")))
        val viewModel = page(page, "old", sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)
        page.cancel()
    }

    @Test
    fun `a row the list has not answered for yet is not an observation`() = runTest {
        // An empty list says nothing about this session: reading it as "not
        // superseded" would make a page opened on an already-superseded session
        // follow it after all, as soon as the row arrived.
        val page = pageScope()
        val sessions = MutableStateFlow(emptyList<SessionSummary>())
        val viewModel = page(page, "old", sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)

        sessions.value = listOf(summary("old", supersededBy = "new"), summary("new"))
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value, "the first sighting of an already-superseded row is not a transition")
        page.cancel()
    }

    @Test
    fun `a replacement never chases a replacement`() = runTest {
        val page = pageScope()
        val sessions = MutableStateFlow(listOf(summary("old"), summary("mid")))
        val viewModel = page(page, "old", sessions)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)

        sessions.value = listOf(summary("old", supersededBy = "mid"), summary("mid"))
        advanceUntilIdle()
        assertEquals("mid", viewModel.followTarget.value)

        // `mid` is itself superseded afterwards: this page already left for it
        // and reports one move only.
        sessions.value = listOf(
            summary("old", supersededBy = "mid"),
            summary("mid", supersededBy = "newest"),
            summary("newest"),
        )
        advanceUntilIdle()
        assertEquals("mid", viewModel.followTarget.value)
        page.cancel()
    }

    @Test
    fun `without a session list nothing moves`() = runTest {
        // The default (JVM tests, a detached page): no source, no follow.
        val page = pageScope()
        val viewModel = ScratchlistViewModel(sessionId = "old", store = FakeScratchlist(), scope = page)
        viewModel.start()
        advanceUntilIdle()
        assertNull(viewModel.followTarget.value)
        // The workbench itself is unchanged by the wiring: its rows are still the
        // ones its store holds for its own session.
        assertEquals(listOf("e1"), viewModel.uiState.value.entries.map { it.entryId })
        page.cancel()
    }
}
