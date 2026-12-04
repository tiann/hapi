package app.hapi.companion.feature.newsession

import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.CodexArchiveSessionResponse
import app.hapi.protocol.wire.CodexDesktopScriptResponse
import app.hapi.protocol.wire.CodexDesktopStatusResponse
import app.hapi.protocol.wire.CodexDesktopSyncRequest
import app.hapi.protocol.wire.CodexDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexLocalSessionsResponse
import app.hapi.protocol.wire.CodexMergeDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.GrokModelsResponse
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachinePathsExistsResponse
import app.hapi.protocol.wire.PiImportSessionsRequest
import app.hapi.protocol.wire.PiImportSessionsResponse
import app.hapi.protocol.wire.PiLocalSessionsResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.SpawnResponse
import app.hapi.protocol.wire.SpawnSessionRequest
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel

/**
 * `CodexImportController.update` must be an atomic read-modify-write
 * (`MutableStateFlow.update`), like every other writer in the ViewModel.
 *
 * What this pins is the mechanism, not a production-reachable schedule: the
 * controller's production scope is `Dispatchers.Default`, where the markers
 * collector, the load/bulk coroutines and `importAtCreate` all write the same
 * `StateFlow`. Real collision pairs (Back vs. response landing, typing vs.
 * init, Clear-all vs. import finishing) only overlap for microseconds, so a
 * stress run along those paths shows no loss — the plain toggle storm below
 * is what makes the non-atomic `value = transform(value)` lose thousands of
 * writes, and it never loses one once the write is a CAS loop.
 */
class CodexImportControllerConcurrencyTest {

    private class UnusedGateway : NewSessionGateway {
        override suspend fun spawn(machineId: String, request: SpawnSessionRequest): SpawnResponse =
            throw UnsupportedOperationException()
        override suspend fun listDirectory(machineId: String, path: String, includeHidden: Boolean): MachineListDirectoryResponse =
            throw UnsupportedOperationException()
        override suspend fun pathsExist(machineId: String, paths: List<String>): MachinePathsExistsResponse =
            throw UnsupportedOperationException()
        override suspend fun agentAvailability(machineId: String): AgentAvailabilityResponse =
            throw UnsupportedOperationException()
        override suspend fun codexModels(machineId: String): CodexModelsResponse =
            throw UnsupportedOperationException()
        override suspend fun grokModels(machineId: String, cwd: String): GrokModelsResponse =
            throw UnsupportedOperationException()
        override suspend fun getCodexSessions(cwd: String?, machineId: String?): CodexLocalSessionsResponse =
            throw UnsupportedOperationException()
        override suspend fun syncCodexSession(sync: CodexDesktopSyncRequest): CodexDesktopScriptResponse =
            throw UnsupportedOperationException()
        override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse =
            throw UnsupportedOperationException()
        override suspend fun archiveCodexSession(sessionId: String, machineId: String?): CodexArchiveSessionResponse =
            throw UnsupportedOperationException()
        override suspend fun getCodexDesktopStatus(): CodexDesktopStatusResponse =
            throw UnsupportedOperationException()
        override suspend fun getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexDuplicateSessionsResponse =
            throw UnsupportedOperationException()
        override suspend fun mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexMergeDuplicateSessionsResponse =
            throw UnsupportedOperationException()
        override suspend fun restartCodexDesktop(): CodexDesktopScriptResponse =
            throw UnsupportedOperationException()
        override suspend fun piSessions(cwd: String?, machineId: String?): PiLocalSessionsResponse =
            throw UnsupportedOperationException()
        override suspend fun importPiSessions(payload: PiImportSessionsRequest): PiImportSessionsResponse =
            throw UnsupportedOperationException()
        override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
            throw UnsupportedOperationException()
    }

    @Test(timeout = 120_000)
    fun `concurrent toggles are never lost`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        try {
            val controller = CodexImportController(scope, UnusedGateway(), MemoryCodexImportedSessionsStore())

            // Every toggle adds a distinct id, so the surviving count is exactly
            // the number of toggles that landed — no parity ambiguity.
            val threads = 4
            val perThread = 5_000
            val start = CountDownLatch(1)
            val workers = (0 until threads).map { t ->
                thread(name = "toggle-$t") {
                    start.await()
                    repeat(perThread) { i -> controller.toggleSession("thread-$t-$i") }
                }
            }
            start.countDown()
            workers.forEach { it.join() }

            assertEquals(
                threads * perThread,
                controller.state.value.dialogSelection.size,
                "every toggle must land in the selection",
            )
        } finally {
            scope.cancel()
        }
    }
}
