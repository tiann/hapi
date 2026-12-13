@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.terminal

import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.store.SessionDetailStore
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest

/**
 * P6w: the terminal route belongs to one session, and follows it when the hub
 * hands that conversation to a newer id after the screen opened
 * (`metadata.supersededBySessionId`, seen on the session detail the terminal
 * already reads). A session already superseded when the shell opened stays: the
 * reader came here by name (web `SessionDetailRoute`'s `observedSessionRef`).
 */
class TerminalSessionFollowTest {

    private val dispatcher = StandardTestDispatcher()

    /** Settle whatever the terminal's readers and the detail flow have queued. */
    private fun advance() {
        dispatcher.scheduler.runCurrent()
    }

    @Test
    fun `the terminal follows a conversation superseded after it opened`() = runTest(dispatcher) {
        val store = FollowSessionStore()
        store.setDetail(detail("s1"))
        val viewModel = viewModel(store)
        advance()

        assertNull(viewModel.followTarget.value)

        store.setDetail(detail("s1", supersededBy = "s2"))
        advance()

        assertEquals("s2", viewModel.followTarget.value)
    }

    @Test
    fun `a terminal opened on an already superseded session stays where it is`() = runTest(dispatcher) {
        val store = FollowSessionStore()
        store.setDetail(detail("s1", supersededBy = "s2"))
        val viewModel = viewModel(store)
        advance()

        assertNull(viewModel.followTarget.value)
    }

    @Test
    fun `a detail that has not loaded yet is not an observation`() = runTest(dispatcher) {
        // The shell opened cold and reads the session itself: the first detail it
        // gets is the one it was opened on, already superseded — a baseline, not a move.
        val store = FollowSessionStore()
        val viewModel = viewModel(store)
        advance()
        assertNull(viewModel.followTarget.value)

        store.setDetail(detail("s1", supersededBy = "s2"))
        advance()

        assertNull(viewModel.followTarget.value)
    }

    // --------------------------------------------------------------- fixtures --

    private fun detail(id: String, supersededBy: String? = null) = Session(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 1,
        updatedAt = 1,
        active = true,
        metadata = SessionMetadata(path = "/repo", host = "mac", supersededBySessionId = supersededBy),
        metadataVersion = 1,
        agentStateVersion = 1,
        thinking = false,
        thinkingAt = 0,
    )

    private fun viewModel(store: FollowSessionStore) = TerminalViewModel(
        sessionId = "s1",
        sessionStore = store,
        gatewayFactory = { listener -> QuietTerminalGateway(listener) },
        scope = CoroutineScope(SupervisorJob() + dispatcher),
    )

    /** A gateway that never connects: this test is about the session's id, not the socket. */
    private class QuietTerminalGateway(private val listener: TerminalEventListener) : TerminalGateway {
        override fun connect() = Unit
        override fun disconnect() = Unit
        override val isConnected: Boolean get() = false
        override fun createTerminal(terminalId: String, cols: Int, rows: Int) = Unit
        override fun write(terminalId: String, data: String) = Unit
        override fun resize(terminalId: String, cols: Int, rows: Int) = Unit
    }

    private class FollowSessionStore : SessionDetailStore {
        override val sessions: StateFlow<List<SessionSummary>> = MutableStateFlow(emptyList())

        private val details = MutableStateFlow<Map<String, Session>>(emptyMap())

        fun setDetail(session: Session) {
            details.value = details.value + (session.id to session)
        }

        override fun sessionDetail(sessionId: String): Flow<Session?> =
            details.map { it[sessionId] }.distinctUntilChanged()

        override suspend fun loadSessionDetail(sessionId: String): Session =
            details.value[sessionId] ?: error("no scripted detail")

        override fun currentDetail(sessionId: String): Session? = details.value[sessionId]

        override fun releaseDetail(sessionId: String) = Unit

        override fun updateDetailLocal(sessionId: String, transform: (Session) -> Session) = Unit

        override suspend fun refresh() = Unit
        override fun scheduleRefresh() = Unit
        override suspend fun fullResync() = Unit
        override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) = Unit
        override suspend fun setPinMode(sessionId: String, mode: String) = Unit
        override suspend fun archiveSession(sessionId: String) = Unit
        override suspend fun renameSession(sessionId: String, name: String) = Unit
        override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) = Unit
        override suspend fun updateSessionSummary(sessionId: String, text: String) = Unit
        override suspend fun suggestSessionTitle(sessionId: String): String = "Suggested title"
        override suspend fun titleSuggestionAvailable(): Boolean = false
        override suspend fun reopenSession(sessionId: String): app.hapi.protocol.wire.ReopenSessionResponse =
            app.hapi.protocol.wire.ReopenSessionResponse(sessionId = sessionId, resumed = true)
    }
}
