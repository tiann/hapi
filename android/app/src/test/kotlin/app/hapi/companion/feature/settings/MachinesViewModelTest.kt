package app.hapi.companion.feature.settings

import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunStarted
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SessionSummaryMetadata
import app.hapi.protocol.wire.SyncEvent
import app.hapi.data.sse.SseSubscriptionKey
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

// ------------------------------------------------------------------ fakes --

private class FakeMachineStore(initial: List<Machine> = emptyList()) : MachineListStore {
    val backing = MutableStateFlow(initial)
    override val machines: StateFlow<List<Machine>> = backing
    override val machineLabels: StateFlow<Map<String, String>> = MutableStateFlow(emptyMap())
    var refreshCalls = 0
    var scheduleRefreshCalls = 0
    var refreshFailure: Exception? = null

    override suspend fun refresh() {
        refreshCalls += 1
        refreshFailure?.let { throw it }
    }

    override fun scheduleRefresh() {
        scheduleRefreshCalls += 1
    }

    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

private class FakeRenameGateway : RenameMachineGateway {
    val calls = mutableListOf<Pair<String, String>>()
    var failure: Exception? = null

    override suspend fun rename(machineId: String, displayName: String) {
        calls += machineId to displayName
        failure?.let { throw it }
    }
}

/** The session list as the machines page reads it: only [sessions] matters here. */
private class FakeSessionListStore(rows: List<SessionSummary> = emptyList()) : SessionListStore {
    val backing = MutableStateFlow(rows)
    override val sessions: StateFlow<List<SessionSummary>> = backing

    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override suspend fun fullResync() {}
    override fun applySessionEvent(scope: SseSubscriptionKey, event: SyncEvent) {}
    override suspend fun setPinMode(sessionId: String, mode: String) {}
    override suspend fun archiveSession(sessionId: String) {}
    override suspend fun renameSession(sessionId: String, name: String) {}
    override suspend fun updateSessionSummary(sessionId: String, text: String) {}
    override suspend fun suggestSessionTitle(sessionId: String): String = ""
    override suspend fun titleSuggestionAvailable(): Boolean = false
    override suspend fun deleteSession(sessionId: String, clearAttachedJobs: Boolean) {}
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
        ReopenSessionResponse(sessionId = sessionId, resumed = true)
}

/** No restart is ever asked of this one: the page's other tests. */
private class FakeRestartGateway : SessionRestartGateway {
    val requests = mutableListOf<SessionRestartAllRequest>()

    override suspend fun runAll(request: SessionRestartAllRequest): SessionRestartRunStarted {
        requests += request
        return SessionRestartRunStarted("run-1")
    }

    override suspend fun currentRun(): SessionRestartRun? = null
    override suspend fun run(runId: String): SessionRestartRun = SessionRestartRun(runId)
    override suspend fun cancelRun(runId: String): SessionRestartCancelResponse = SessionRestartCancelResponse()
}

private class MachinesHarness(testScope: TestScope, sessions: List<SessionSummary> = emptyList()) {
    val store = FakeMachineStore(
        listOf(
            machine(
                id = "m1",
                host = "devbox.local",
                platform = "darwin",
                displayName = "My laptop",
            ),
            machine(id = "m2", host = "server", platform = "linux"),
            machine(id = "m3"), // no metadata at all
        ),
    )
    val sessionStore = FakeSessionListStore(sessions)
    val gateway = FakeRenameGateway()
    val restartGateway = FakeRestartGateway()
    val viewModel = MachinesViewModel(
        machineStore = store,
        renameGateway = gateway,
        scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScope.testScheduler)),
        sessionStore = sessionStore,
        restartGateway = restartGateway,
    )
}

private fun machine(
    id: String,
    host: String = "devbox",
    platform: String = "linux",
    displayName: String? = null,
    metadata: MachineMetadata? = MachineMetadata(
        host = host,
        platform = platform,
        happyCliVersion = "1.0.0",
        displayName = displayName,
    ),
): Machine = Machine(
    id = id,
    namespace = "default",
    seq = 1,
    createdAt = 1,
    updatedAt = 1,
    active = true,
    activeAt = 1,
    metadata = metadata,
    metadataVersion = 1,
    runnerState = null,
    runnerStateVersion = 1,
)

private fun session(
    id: String,
    active: Boolean,
    machineId: String?,
    name: String? = null,
    path: String = "/work/one",
): SessionSummary = SessionSummary(
    id = id,
    active = active,
    metadata = SessionSummaryMetadata(name = name, path = path, machineId = machineId),
)

// ----------------------------------------------------------------- tests --

class MachinesViewModelTest {

    @Test
    fun `entry schedules a silent store refresh`() = runTest {
        val harness = MachinesHarness(this)
        assertEquals(1, harness.store.scheduleRefreshCalls)
    }

    @Test
    fun `rename sends the trimmed draft and refreshes the store`() = runTest {
        val harness = MachinesHarness(this)
        // Whitespace mirrors the web draft.trim() before compare/send.
        val outcome = harness.viewModel.rename("m1", "  Studio Mac  ")

        assertEquals(RenameOutcome.Saved, outcome)
        assertEquals(listOf("m1" to "Studio Mac"), harness.gateway.calls)
        assertEquals(1, harness.store.refreshCalls)
    }

    @Test
    fun `empty draft clears the custom name back to the hostname`() = runTest {
        val harness = MachinesHarness(this)

        assertEquals(RenameOutcome.Saved, harness.viewModel.rename("m1", ""))

        assertEquals(listOf("m1" to ""), harness.gateway.calls)
    }

    @Test
    fun `unchanged draft skips the request entirely`() = runTest {
        val harness = MachinesHarness(this)

        // Same as the stored display name → no request, editing just exits.
        assertEquals(RenameOutcome.Unchanged, harness.viewModel.rename("m1", "My laptop"))
        // A machine without a display name: empty draft = no change either.
        assertEquals(RenameOutcome.Unchanged, harness.viewModel.rename("m2", "  "))

        assertTrue(harness.gateway.calls.isEmpty())
        assertEquals(0, harness.store.refreshCalls)
    }

    @Test
    fun `draft matching the host but not the stored name still sends`() = runTest {
        val harness = MachinesHarness(this)
        // Web compares against displayName ("" here), never the host fallback.
        assertEquals(RenameOutcome.Saved, harness.viewModel.rename("m2", "server"))
        assertEquals(listOf("m2" to "server"), harness.gateway.calls)
    }

    @Test
    fun `gateway failure reports Failed without refreshing`() = runTest {
        val harness = MachinesHarness(this)
        harness.gateway.failure = RuntimeException("hub down")

        assertEquals(RenameOutcome.Failed, harness.viewModel.rename("m1", "new name"))

        assertEquals(0, harness.store.refreshCalls)
    }

    @Test
    fun `refresh failure after a successful rename still counts as Saved`() = runTest {
        val harness = MachinesHarness(this)
        harness.store.refreshFailure = RuntimeException("flaky")

        assertEquals(RenameOutcome.Saved, harness.viewModel.rename("m1", "new name"))
        assertEquals(listOf("m1" to "new name"), harness.gateway.calls)
    }

    @Test
    fun `unknown machine id still sends the request`() = runTest {
        val harness = MachinesHarness(this)
        // No baseline to compare against — the web row always has its machine,
        // but a vanished entry must not silently swallow an explicit save.
        assertEquals(RenameOutcome.Saved, harness.viewModel.rename("gone", "name"))
        assertEquals(listOf("gone" to "name"), harness.gateway.calls)
    }
}

/**
 * P6p: what the session list says to this page — the header's count of online
 * sessions, the count a machine's own button takes, and the names the restart
 * dialog says (`machines.tsx`: `online`, `onlineOf`, `sessionName`).
 */
class MachinesOnlineSessionsTest {

    private fun rows() = listOf(
        session("s1", active = true, machineId = "m1", name = "Fix the parser"),
        session("s2", active = true, machineId = "m1", path = "/work/two"),
        session("s3", active = true, machineId = "m2", name = "Nightly"),
        // A session of no machine counts in the page's own total, names no machine's.
        session("s4", active = true, machineId = null, name = "Orphan"),
        // Not online: counted nowhere.
        session("s5", active = false, machineId = "m1", name = "Archived one"),
    )

    @Test
    fun `online sessions are counted in all and per machine`() = runTest {
        val harness = MachinesHarness(this, rows())
        runCurrent()

        val online = harness.viewModel.online.value
        assertEquals(4, online.total)
        assertEquals(2, online.countFor("m1"))
        assertEquals(1, online.countFor("m2"))
        assertEquals(0, online.countFor("m3"))
    }

    @Test
    fun `a session is named by its name, else the last part of its path`() = runTest {
        val harness = MachinesHarness(this, rows())
        runCurrent()

        val vm = harness.viewModel
        assertEquals("Fix the parser", vm.sessionName("s1"))
        assertEquals("two", vm.sessionName("s2"))
        // A session the list no longer holds names nothing; the dialog falls back to the id.
        assertEquals(null, vm.sessionName("gone"))
    }

    @Test
    fun `a machine is named by its title for the reason that names one`() = runTest {
        val harness = MachinesHarness(this, rows())
        runCurrent()

        assertEquals("My laptop", harness.viewModel.machineName("m1"))
        assertEquals("server", harness.viewModel.machineName("m2"))
        assertEquals(null, harness.viewModel.machineName("gone"))
    }

    @Test
    fun `the session list stays the live source of the counts`() = runTest {
        val harness = MachinesHarness(this, rows())
        runCurrent()
        assertEquals(4, harness.viewModel.online.value.total)

        harness.sessionStore.backing.value = harness.sessionStore.backing.value.dropLast(4)
        runCurrent()

        assertEquals(1, harness.viewModel.online.value.total)
        assertEquals(1, harness.viewModel.online.value.countFor("m1"))
    }
}

class MachinesUiTest {

    @Test
    fun `title prefers display name then host then id prefix`() {
        assertEquals(
            "My laptop",
            MachinesUi.title(machine("m1", host = "devbox", displayName = "My laptop")),
        )
        assertEquals("devbox", MachinesUi.title(machine("m1", host = "devbox")))
        // Default host is "devbox" — drop it to reach the id-prefix fallback.
        assertEquals("abcdefgh", MachinesUi.title(machine("abcdefghijk", host = "")))
        // Blank strings fall through like the web's JS ||-chain.
        assertEquals("devbox", MachinesUi.title(machine("m1", host = "devbox", displayName = "")))
        assertEquals("abcdefgh", MachinesUi.title(machine("abcdefghijk", metadata = null)))
    }

    @Test
    fun `subtitle joins host and platform and drops blanks`() {
        assertEquals("devbox.local · darwin", MachinesUi.subtitle(machine("m1", host = "devbox.local", platform = "darwin")))
        assertEquals("devbox", MachinesUi.subtitle(machine("m1", host = "devbox", platform = "")))
        assertEquals(null, MachinesUi.subtitle(machine("m1", host = "", platform = "")))
        assertEquals(null, MachinesUi.subtitle(machine("m1", metadata = null)))
    }
}
