@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.newsession

import app.hapi.data.api.ApiError
import app.hapi.data.store.AgyCatalogAnnouncements
import app.hapi.data.store.MachineListStore
import app.hapi.companion.feature.directorybrowser.DirectoryBrowserPrefs
import app.hapi.protocol.catalog.AgentFlavor
import app.hapi.protocol.catalog.ClaudeModels
import app.hapi.protocol.wire.AgentAvailabilityEntry
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.AgyModelSummary
import app.hapi.protocol.wire.AgyModelsResponse
import app.hapi.protocol.wire.CodexArchiveSessionResponse
import app.hapi.protocol.wire.CodexDesktopScriptResponse
import app.hapi.protocol.wire.CodexDesktopStatusResponse
import app.hapi.protocol.wire.CodexDesktopSyncRequest
import app.hapi.protocol.wire.CodexDuplicateSessionGroup
import app.hapi.protocol.wire.CodexDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexLocalSessionSummary
import app.hapi.protocol.wire.CodexLocalSessionsResponse
import app.hapi.protocol.wire.CodexMergeDuplicateSessionsResponse
import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.CodexModelSummary
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.CopilotModelSummary
import app.hapi.protocol.wire.CopilotModelsResponse
import app.hapi.protocol.wire.CursorModelsResponse
import app.hapi.protocol.wire.DshModelSummary
import app.hapi.protocol.wire.DshModelsResponse
import app.hapi.protocol.wire.GrokModelSummary
import app.hapi.protocol.wire.GrokModelsResponse
import app.hapi.protocol.wire.GrokReasoningEffortOption
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.KimiModelSummary
import app.hapi.protocol.wire.KimiModelsResponse
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineDirectoryEntry
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.MachinePathsExistsResponse
import app.hapi.protocol.wire.OpencodeModelSummary
import app.hapi.protocol.wire.OpencodeModelVariantsResponse
import app.hapi.protocol.wire.OpencodeModelsResponse
import app.hapi.protocol.wire.PiModelSummary
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.PiImportResult
import app.hapi.protocol.wire.PiImportSessionsRequest
import app.hapi.protocol.wire.PiImportSessionsResponse
import app.hapi.protocol.wire.PiLocalSessionSummary
import app.hapi.protocol.wire.PiLocalSessionsResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.SpawnResponse
import app.hapi.protocol.wire.LocalImportError
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import app.hapi.protocol.wire.LocalImportResponse
import app.hapi.protocol.wire.LocalImportResult
import app.hapi.protocol.wire.LocalSessionItem
import app.hapi.protocol.wire.LocalSessionsResponse
import app.hapi.protocol.wire.PeerSpawnDefaults
import app.hapi.protocol.wire.SpawnSessionRequest
import app.hapi.protocol.wire.SyncEvent
import kotlin.coroutines.Continuation
import kotlinx.coroutines.CompletableDeferred
import kotlin.coroutines.suspendCoroutine
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonPrimitive

// ------------------------------------------------------------------ fakes --

private class FakeGateway : NewSessionGateway {
    val listDirectoryCalls = mutableListOf<Pair<String, String>>()
    val pathsExistCalls = mutableListOf<Pair<String, List<String>>>()
    val spawnCalls = mutableListOf<Pair<String, SpawnSessionRequest>>()
    val codexCalls = mutableListOf<String>()
    val availabilityCalls = mutableListOf<String>()
    val grokCalls = mutableListOf<Pair<String, String>>()
    val includeHiddenCalls = mutableListOf<Boolean>()
    val codexSessionsCalls = mutableListOf<Pair<String?, String?>>()
    val syncCalls = mutableListOf<CodexDesktopSyncRequest>()
    val resumeCalls = mutableListOf<Pair<String, String?>>()
    val piSessionsCalls = mutableListOf<Pair<String?, String?>>()
    val piImportCalls = mutableListOf<PiImportSessionsRequest>()
    val piReopenCalls = mutableListOf<String>()
    val localListCalls = mutableListOf<Triple<LocalImportFlavor, String?, String?>>()
    val localImportCalls = mutableListOf<Pair<LocalImportFlavor, LocalImportRequest>>()
    var localSessionsResult: LocalSessionsResponse = LocalSessionsResponse(success = true, sessions = emptyList())
    var localListWait: CompletableDeferred<Unit>? = null
    var localImportResult: LocalImportResponse = LocalImportResponse(success = true)

    var entries: List<MachineDirectoryEntry> = emptyList()
    var existsAnswer: (String) -> Boolean? = { true }
    var spawnResult: SpawnResponse = SpawnResponse(type = "success", sessionId = "s-new")
    /** When set, the spawn request fails with it (a hub that answered 4xx/5xx). */
    var spawnThrows: Exception? = null
    var codexResult: CodexModelsResponse = CodexModelsResponse(success = true, models = emptyList())
    var codexThrows: Exception? = null
    var codexSessionsResult: CodexLocalSessionsResponse =
        CodexLocalSessionsResponse(success = true, sessions = emptyList())
    var codexSessionsThrows: Exception? = null
    var syncResult: CodexDesktopScriptResponse = CodexDesktopScriptResponse(success = true)
    var syncThrows: Exception? = null
    var resumeResult: ResumeSessionResponse = ResumeSessionResponse(sessionId = "s-resumed")
    var resumeThrows: Exception? = null
    var archiveResult: CodexArchiveSessionResponse = CodexArchiveSessionResponse(success = true)
    var statusResult: CodexDesktopStatusResponse =
        CodexDesktopStatusResponse(success = true, codexClientAvailable = true)
    var duplicateResult: CodexDuplicateSessionsResponse = CodexDuplicateSessionsResponse(success = true)
    var mergeResult: CodexMergeDuplicateSessionsResponse =
        CodexMergeDuplicateSessionsResponse(success = true)
    var piSessionsResult: PiLocalSessionsResponse =
        PiLocalSessionsResponse(success = true, sessions = emptyList())
    var piSessionsThrows: Exception? = null
    var piImportResult: PiImportSessionsResponse = PiImportSessionsResponse(success = true)
    var piReopenResult: ReopenSessionResponse =
        ReopenSessionResponse(sessionId = "hapi-reopened", resumed = true)
    var availabilityResult = AgentAvailabilityResponse(
        AgentFlavor.CREATABLE.map { AgentAvailabilityEntry(agent = it.id, available = true) },
    )
    var availabilityThrows: Exception? = null
    /** The hub's spawn defaults the gateway answers with (batch 44); null = a hub without any. */
    var hubSpawn: PeerSpawnDefaults? = null
    /** When set, the hub-settings answer waits for it: the form while the defaults are on their way. */
    var hubWait: CompletableDeferred<Unit>? = null
    var hubThrows: Exception? = null
    /** When set, the check waits for it: the state while the answer is on its way.
     */
    var availabilityWait: CompletableDeferred<Unit>? = null
    var outsideWorkspaceRoots: Set<String> = emptySet()
    var listDirectoryHandler: (suspend (String, Boolean) -> MachineListDirectoryResponse)? = null

    override suspend fun spawn(machineId: String, request: SpawnSessionRequest): SpawnResponse {
        spawnCalls.add(machineId to request)
        spawnThrows?.let { throw it }
        return spawnResult
    }

    override suspend fun listDirectory(
        machineId: String,
        path: String,
        includeHidden: Boolean,
    ): MachineListDirectoryResponse {
        listDirectoryCalls.add(machineId to path)
        includeHiddenCalls.add(includeHidden)
        listDirectoryHandler?.let { return it(path, includeHidden) }
        return MachineListDirectoryResponse(success = true, entries = entries)
    }

    override suspend fun pathsExist(machineId: String, paths: List<String>): MachinePathsExistsResponse {
        pathsExistCalls.add(machineId to paths)
        return MachinePathsExistsResponse(
            exists = paths.mapNotNull { path -> existsAnswer(path)?.let { path to it } }.toMap(),
            outsideWorkspaceRoots = paths.filter { it in outsideWorkspaceRoots }.takeIf { it.isNotEmpty() },
        )
    }

    override suspend fun agentAvailability(machineId: String): AgentAvailabilityResponse {
        availabilityCalls.add(machineId)
        availabilityWait?.await()
        availabilityThrows?.let { throw it }
        return availabilityResult
    }

    override suspend fun hubSpawnDefaults(): PeerSpawnDefaults? {
        hubWait?.await()
        hubThrows?.let { throw it }
        return hubSpawn
    }

    override suspend fun codexModels(machineId: String): CodexModelsResponse {
        codexCalls.add(machineId)
        codexThrows?.let { throw it }
        return codexResult
    }

    // Flavor catalogs: every call recorded (args included) with a queue of
    // scripted results — dequeue per call, last entry repeats.
    val agyCalls = mutableListOf<Pair<String, Boolean>>()
    val piCalls = mutableListOf<String>()
    val dshCalls = mutableListOf<String>()
    val cursorCalls = mutableListOf<String>()
    val opencodeModelsCalls = mutableListOf<Pair<String, String>>()
    val opencodeVariantsCalls = mutableListOf<Pair<String, String?>>()
    val copilotCalls = mutableListOf<Pair<String, String>>()
    val kimiCalls = mutableListOf<Pair<String, String>>()
    val claudeCalls = mutableListOf<String>()

    var agyResults = mutableListOf<AgyModelsResponse>()
    var piResults = mutableListOf<PiModelsResponse>()
    var dshResults = mutableListOf<DshModelsResponse>()
    var cursorResults = mutableListOf<CursorModelsResponse>()
    var opencodeModelsResults = mutableListOf<OpencodeModelsResponse>()
    var opencodeVariantsResults = mutableListOf<OpencodeModelVariantsResponse>()
    var grokResults = mutableListOf<GrokModelsResponse>()
    var copilotResults = mutableListOf<CopilotModelsResponse>()
    var kimiResults = mutableListOf<KimiModelsResponse>()
    var claudeResults = mutableListOf<ClaudeModelsResponse>()
    var claudeThrows: Exception? = null

    /** Upstream-style single scripted result (the queue wins when non-empty). */
    var grokResult: GrokModelsResponse = GrokModelsResponse(success = true)
    var grokThrows: Exception? = null

    /** Optional suspending intercepts to park a fetch in Loading. */
    var agyHandler: (suspend (String, Boolean) -> AgyModelsResponse)? = null
    var cursorHandler: (suspend (String) -> CursorModelsResponse)? = null
    var grokHandler: (suspend (String, String) -> GrokModelsResponse)? = null

    private fun <T> dequeue(queue: MutableList<T>, fallback: T): T =
        synchronized(queue) {
            if (queue.size > 1) queue.removeAt(0) else queue.firstOrNull() ?: fallback
        }

    override suspend fun agyModels(machineId: String, refresh: Boolean): AgyModelsResponse {
        agyCalls.add(machineId to refresh)
        agyHandler?.let { return it(machineId, refresh) }
        return dequeue(agyResults, AgyModelsResponse(success = true))
    }

    override suspend fun cursorModels(machineId: String): CursorModelsResponse {
        cursorCalls.add(machineId)
        cursorHandler?.let { return it(machineId) }
        return dequeue(cursorResults, CursorModelsResponse(success = true))
    }

    override suspend fun grokModels(machineId: String, cwd: String): GrokModelsResponse {
        grokCalls.add(machineId to cwd)
        grokThrows?.let { throw it }
        grokHandler?.let { return it(machineId, cwd) }
        return if (grokResults.isNotEmpty()) dequeue(grokResults, grokResult) else grokResult
    }

    override suspend fun piModels(machineId: String): PiModelsResponse {
        piCalls.add(machineId)
        return dequeue(piResults, PiModelsResponse(success = true))
    }

    override suspend fun dshModels(machineId: String): DshModelsResponse {
        dshCalls.add(machineId)
        return dequeue(dshResults, DshModelsResponse(success = true))
    }

    override suspend fun opencodeModels(machineId: String, cwd: String): OpencodeModelsResponse {
        opencodeModelsCalls.add(machineId to cwd)
        return dequeue(opencodeModelsResults, OpencodeModelsResponse(success = true))
    }

    override suspend fun opencodeModelVariants(machineId: String, cwd: String?): OpencodeModelVariantsResponse {
        opencodeVariantsCalls.add(machineId to cwd)
        return dequeue(opencodeVariantsResults, OpencodeModelVariantsResponse(success = true))
    }

    override suspend fun copilotModels(machineId: String, cwd: String): CopilotModelsResponse {
        copilotCalls.add(machineId to cwd)
        return dequeue(copilotResults, CopilotModelsResponse(success = true))
    }

    override suspend fun kimiModels(machineId: String, cwd: String): KimiModelsResponse {
        kimiCalls.add(machineId to cwd)
        return dequeue(kimiResults, KimiModelsResponse(success = true))
    }

    override suspend fun claudeModels(machineId: String): ClaudeModelsResponse {
        claudeCalls.add(machineId)
        claudeThrows?.let { throw it }
        return dequeue(claudeResults, ClaudeModelsResponse(success = true))
    }

    override suspend fun getCodexSessions(
        cwd: String?,
        machineId: String?,
    ): CodexLocalSessionsResponse {
        codexSessionsCalls.add(cwd to machineId)
        codexSessionsThrows?.let { throw it }
        return codexSessionsResult
    }

    override suspend fun syncCodexSession(sync: CodexDesktopSyncRequest): CodexDesktopScriptResponse {
        syncCalls.add(sync)
        syncThrows?.let { throw it }
        return syncResult
    }

    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse {
        resumeCalls.add(sessionId to permissionMode)
        resumeThrows?.let { throw it }
        return resumeResult
    }

    override suspend fun archiveCodexSession(
        sessionId: String,
        machineId: String?,
    ): CodexArchiveSessionResponse = archiveResult

    override suspend fun getCodexDesktopStatus(): CodexDesktopStatusResponse = statusResult

    override suspend fun getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexDuplicateSessionsResponse =
        duplicateResult

    override suspend fun mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexMergeDuplicateSessionsResponse =
        mergeResult

    override suspend fun restartCodexDesktop(): CodexDesktopScriptResponse = CodexDesktopScriptResponse(success = true)

    override suspend fun piSessions(cwd: String?, machineId: String?): PiLocalSessionsResponse {
        piSessionsCalls.add(cwd to machineId)
        piSessionsThrows?.let { throw it }
        return piSessionsResult
    }

    override suspend fun importPiSessions(payload: PiImportSessionsRequest): PiImportSessionsResponse {
        piImportCalls.add(payload)
        return piImportResult
    }

    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse {
        piReopenCalls.add(sessionId)
        return piReopenResult
    }

    override suspend fun localSessions(flavor: LocalImportFlavor, cwd: String?, machineId: String?): LocalSessionsResponse {
        localListCalls.add(Triple(flavor, cwd, machineId))
        localListWait?.await()
        return localSessionsResult
    }

    override suspend fun importLocalSessions(flavor: LocalImportFlavor, request: LocalImportRequest): LocalImportResponse {
        localImportCalls.add(flavor to request)
        return localImportResult
    }
}

private class FakeMachineStore(initial: List<Machine> = emptyList()) : MachineListStore {
    val backing = MutableStateFlow(initial)
    override val machines: StateFlow<List<Machine>> = backing
    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

private class FakePrefs(
    var stored: NewSessionPrefsData = NewSessionPrefsData(),
    var draft: NewSessionForm? = null,
) : NewSessionPrefs {
    var draftCleared = false

    override suspend fun readPrefs(): NewSessionPrefsData = stored
    override suspend fun writePrefs(data: NewSessionPrefsData) {
        stored = data
    }

    override suspend fun readDraft(): NewSessionForm? = draft
    override suspend fun writeDraft(draft: NewSessionForm) {
        this.draft = draft
    }

    override suspend fun clearDraft() {
        draft = null
        draftCleared = true
    }
}

private class FakeBrowserPrefs(
    var stored: Boolean = false,
) : DirectoryBrowserPrefs {
    val writes = mutableListOf<Boolean>()

    override suspend fun readShowHidden(): Boolean = stored

    override suspend fun writeShowHidden(showHidden: Boolean) {
        writes += showHidden
        stored = showHidden
    }
}

private fun machine(
    id: String,
    host: String = "devbox",
    homeDir: String? = null,
    workspaceRoots: List<String>? = null,
): Machine = Machine(
    id = id,
    namespace = "default",
    seq = 1,
    createdAt = 1,
    updatedAt = 1,
    active = true,
    activeAt = 1,
    metadata = MachineMetadata(
        host = host,
        platform = "linux",
        happyCliVersion = "1.0.0",
        homeDir = homeDir,
        workspaceRoots = workspaceRoots,
    ),
    metadataVersion = 1,
    runnerState = null,
    runnerStateVersion = 1,
)

private fun dir(name: String) = MachineDirectoryEntry(name = name, type = "directory")

private fun encode(request: SpawnSessionRequest): JsonObject =
    HapiJson.encodeToJsonElement(SpawnSessionRequest.serializer(), request) as JsonObject

// ---------------------------------------------------- spawn body exactness --

class SpawnBodyTest {

    @Test
    fun `claude simple session with model, effort and permission mode`() {
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(
                    machineId = "m1",
                    directory = " /data/github/hapi ",
                    agent = "claude",
                    model = "opus",
                    effort = "high",
                    permissionMode = "plan",
                    yolo = true,
                ),
                codexFastTierVisible = false,
            ),
        )
        // Exact SpawnSessionRequestSchema field set — claude is on the native
        // permission select now, so permissionMode IS sent (even a picked
        // non-default mode) and yolo is absent, even when set on the form (a
        // stale toggle value from before the flavor switch).
        assertEquals(
            setOf("directory", "agent", "model", "effort", "permissionMode", "sessionType"),
            body.keys,
        )
        assertEquals("/data/github/hapi", body["directory"]!!.jsonPrimitive.content)
        assertEquals("claude", body["agent"]!!.jsonPrimitive.content)
        assertEquals("opus", body["model"]!!.jsonPrimitive.content)
        assertEquals("high", body["effort"]!!.jsonPrimitive.content)
        assertEquals("plan", body["permissionMode"]!!.jsonPrimitive.content)
        assertEquals("simple", body["sessionType"]!!.jsonPrimitive.content)
        assertNull(body["yolo"])
    }

    @Test
    fun `codex worktree with reasoning effort, permission mode, plan and fast tier`() {
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(
                    machineId = "m1",
                    directory = "/repo",
                    agent = "codex",
                    model = "gpt-5.2-codex",
                    modelReasoningEffort = "high",
                    permissionMode = "read-only",
                    yolo = true, // must NOT leak into the body for codex-family
                    sessionType = SESSION_TYPE_WORKTREE,
                    worktreeName = "  feature-x  ",
                    serviceTier = "fast",
                    collaborationMode = "plan",
                ),
                codexFastTierVisible = true,
            ),
        )
        assertEquals(
            setOf(
                "directory", "agent", "model", "modelReasoningEffort", "permissionMode",
                "sessionType", "worktreeName", "serviceTier", "collaborationMode",
            ),
            body.keys,
        )
        assertEquals("codex", body["agent"]!!.jsonPrimitive.content)
        assertEquals("gpt-5.2-codex", body["model"]!!.jsonPrimitive.content)
        assertEquals("high", body["modelReasoningEffort"]!!.jsonPrimitive.content)
        assertEquals("read-only", body["permissionMode"]!!.jsonPrimitive.content)
        assertEquals("worktree", body["sessionType"]!!.jsonPrimitive.content)
        assertEquals("feature-x", body["worktreeName"]!!.jsonPrimitive.content)
        assertEquals("fast", body["serviceTier"]!!.jsonPrimitive.content)
        assertEquals("plan", body["collaborationMode"]!!.jsonPrimitive.content)
        assertNull(body["yolo"])
        assertNull(body["startingMode"], "startingMode stays unset in v1 (runner defaults to remote)")
    }

    /**
     * ★ Berry is the only flavor that sends `yolo` (2026-12-04, batch 43): Antigravity and Cursor are on the
     * web's mode select and send `permissionMode`, as grok and the codex-family flavors do.
     */
    @Test
    fun `grok sends permissionMode not yolo, cursor sends its mode, berry alone sends yolo`() {
        val grok = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "grok", permissionMode = "auto", yolo = true),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "permissionMode", "sessionType"), grok.keys)
        assertEquals("auto", grok["permissionMode"]!!.jsonPrimitive.content)

        val cursor = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "cursor", yolo = true, model = "sonic", permissionMode = "ask"),
                codexFastTierVisible = false,
            ),
        )
        // Cursor ALWAYS pins the wire model (`auto` or the exact id — the CLI
        // needs the explicit flag, web `resolvedModel` for cursor). Its permission
        // is its mode; the toggle's value is not sent.
        assertEquals(setOf("directory", "agent", "model", "permissionMode", "sessionType"), cursor.keys)
        assertEquals("sonic", cursor["model"]!!.jsonPrimitive.content)
        assertEquals("ask", cursor["permissionMode"]!!.jsonPrimitive.content)

        val berry = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "berry", yolo = true),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "yolo", "sessionType"), berry.keys)
        assertEquals(true, berry["yolo"]!!.jsonPrimitive.boolean)

        val cursorAuto = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "cursor"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals("auto", cursorAuto["model"]!!.jsonPrimitive.content)
        assertEquals("default", cursorAuto["permissionMode"]!!.jsonPrimitive.content)
    }

    @Test
    fun `flavor spawn bodies map model, effort and permission fields per flavor`() {
        // agy: catalog model when picked, omitted when auto; its permission is its mode (★ batch 43: `yolo`
        // is not sent any more) — and a form still carrying `default`, which Antigravity lacks, sends Request Review.
        val agy = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "agy", model = "gemini-3.7-flash-high", yolo = true, permissionMode = "always-proceed"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "model", "permissionMode", "sessionType"), agy.keys)
        assertEquals("gemini-3.7-flash-high", agy["model"]!!.jsonPrimitive.content)
        assertEquals("always-proceed", agy["permissionMode"]!!.jsonPrimitive.content)
        val agyAuto = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "agy"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "permissionMode", "sessionType"), agyAuto.keys)
        assertEquals("request-review", agyAuto["permissionMode"]!!.jsonPrimitive.content)

        // opencode: model + modelReasoningEffort + native permissionMode, never yolo.
        val opencode = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(
                    directory = "/repo",
                    agent = "opencode",
                    model = "glm-5.3",
                    modelReasoningEffort = "high",
                    yolo = true,
                ),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(
            setOf("directory", "agent", "model", "modelReasoningEffort", "permissionMode", "sessionType"),
            opencode.keys,
        )
        assertEquals("default", opencode["permissionMode"]!!.jsonPrimitive.content)

        // grok: catalog model + launch effort + permissionMode (auto honored).
        val grok = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "grok", model = "grok-4", effort = "high"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "model", "effort", "permissionMode", "sessionType"), grok.keys)
        assertEquals("high", grok["effort"]!!.jsonPrimitive.content)

        // pi: provider-qualified model + launch effort; managed permission → no permissionMode.
        val pi = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "pi", model = "anthropic/claude", effort = "low"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "model", "effort", "yolo", "sessionType"), pi.keys)

        // copilot/kimi: catalog model + native permissionMode, no effort.
        val copilot = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "copilot", model = "gpt-5.2"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "model", "permissionMode", "copilotAgentMode", "sessionType"), copilot.keys)
        val kimi = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "kimi", model = "k2", effort = "high"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "model", "permissionMode", "sessionType"), kimi.keys)
    }

    @Test
    fun `dsh forwards chosen permission mode and omits yolo`() {
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "dsh", yolo = true, permissionMode = "yolo"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "permissionMode", "sessionType"), body.keys)
        assertEquals("yolo", body["permissionMode"]!!.jsonPrimitive.content)

        // Catalog model ids are opaque `["provider","model"]` tuples sent
        // back verbatim; `auto` (Default) omits the model entirely.
        val withModel = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(
                    directory = "/repo",
                    agent = "dsh",
                    model = "[\"newapi\",\"glm-5.3\"]",
                    permissionMode = "default",
                ),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "model", "permissionMode", "sessionType"), withModel.keys)
        assertEquals("[\"newapi\",\"glm-5.3\"]", withModel["model"]!!.jsonPrimitive.content)
    }

    @Test
    fun `hermes forwards chosen permission mode and omits yolo`() {
        // Hermes joined the codex-family native select (web
        // `codexFamilyPermissionAgents.ts`), so the create form sends its
        // permissionMode instead of the legacy YOLO toggle.
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "hermes", yolo = true, permissionMode = "safe-yolo"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "permissionMode", "sessionType"), body.keys)
        assertEquals("safe-yolo", body["permissionMode"]!!.jsonPrimitive.content)
    }

    @Test
    fun `zcode forwards chosen permission mode and omits yolo`() {
        // ZCode joined the codex-family native select like hermes (web
        // `codexFamilyPermissionAgents.ts`); its mode list maps onto the
        // bridge's ZCODE_ACP_MODE axis (default/read-only/safe-yolo/yolo).
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "zcode", yolo = true, permissionMode = "read-only"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "permissionMode", "sessionType"), body.keys)
        assertEquals("read-only", body["permissionMode"]!!.jsonPrimitive.content)
    }

    @Test
    fun `berry stays on the legacy yolo toggle and sends no model`() {
        // Berry is not a codex-family permission agent (web parity): the
        // YOLO toggle maps to the `yolo` wire field, and its runtime-discovered
        // models mean no launch-time model is sent.
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "berry", yolo = true, model = "auto"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(
            setOf("directory", "agent", "yolo", "sessionType"),
            body.keys,
        )
        assertEquals(true, body["yolo"]!!.jsonPrimitive.boolean)
    }

    @Test
    fun `codex default selections send no optional fields, fast tier hidden sends no serviceTier`() {
        val body = encode(
            NewSessionLogic.buildSpawnRequest(
                NewSessionForm(directory = "/repo", agent = "codex", serviceTier = "fast"),
                codexFastTierVisible = false,
            ),
        )
        assertEquals(setOf("directory", "agent", "permissionMode", "sessionType"), body.keys)
        assertEquals("default", body["permissionMode"]!!.jsonPrimitive.content)
    }
}

// -------------------------------------------------------------- pure logic --

class NewSessionLogicTest {

    @Test
    fun `parent query derivation`() {
        assertEquals(
            NewSessionLogic.ParentQuery("/data", "gi"),
            NewSessionLogic.parentQuery("/data/gi"),
        )
        assertEquals(
            NewSessionLogic.ParentQuery("/data", ""),
            NewSessionLogic.parentQuery("/data/"),
        )
        assertEquals(
            NewSessionLogic.ParentQuery("/", "d"),
            NewSessionLogic.parentQuery("/d"),
        )
        assertEquals(
            NewSessionLogic.ParentQuery("/", ""),
            NewSessionLogic.parentQuery("/"),
        )
        assertNull(NewSessionLogic.parentQuery("relative/path"))
        assertNull(NewSessionLogic.parentQuery(""))
    }

    @Test
    fun `suggestions filter directories by prefix and join with parent`() {
        val query = NewSessionLogic.ParentQuery("/data", "gi")
        val entries = listOf(
            dir("github"),
            dir("gists"),
            dir("archive"),
            MachineDirectoryEntry(name = "gitconfig", type = "file"),
        )
        assertEquals(
            listOf("/data/github", "/data/gists"),
            NewSessionLogic.buildSuggestions(query, entries),
        )
        // Root parent must not double the slash.
        assertEquals(
            listOf("/data"),
            NewSessionLogic.buildSuggestions(NewSessionLogic.ParentQuery("/", "da"), listOf(dir("data"))),
        )
    }

    @Test
    fun `windows drive and UNC autocomplete preserve separators`() {
        assertEquals(
            NewSessionLogic.ParentQuery("C:\\Users", "pro", "\\"),
            NewSessionLogic.parentQuery("C:\\Users\\pro"),
        )
        assertEquals(
            NewSessionLogic.ParentQuery("C:\\", "Use", "\\"),
            NewSessionLogic.parentQuery("C:\\Use"),
        )
        assertEquals(
            NewSessionLogic.ParentQuery("\\\\server\\share", "pro", "\\"),
            NewSessionLogic.parentQuery("\\\\server\\share\\pro"),
        )
        assertEquals(
            listOf("C:\\Users\\projects"),
            NewSessionLogic.buildSuggestions(
                NewSessionLogic.ParentQuery("C:\\Users", "pro", "\\"),
                listOf(dir("projects")),
            ),
        )
    }

    @Test
    fun `recent paths LRU dedupes to front and caps at 8`() {
        var list = emptyList<String>()
        for (i in 1..10) list = NewSessionLogic.pushRecent(list, "/p$i")
        assertEquals(8, list.size)
        assertEquals("/p10", list.first())
        assertEquals("/p3", list.last())

        list = NewSessionLogic.pushRecent(list, "/p5")
        assertEquals("/p5", list.first())
        assertEquals(8, list.size)
        assertEquals(list.toSet().size, list.size)

        assertEquals(list, NewSessionLogic.pushRecent(list, "   "))
    }

    @Test
    fun `worktree name validation`() {
        assertNull(NewSessionLogic.worktreeNameError(""))
        assertNull(NewSessionLogic.worktreeNameError("feature-x"))
        assertNull(NewSessionLogic.worktreeNameError("Fix Bug #42"))
        assertNotNull(NewSessionLogic.worktreeNameError("---"))
        assertNotNull(NewSessionLogic.worktreeNameError("!!!"))
    }

    @Test
    fun `codex fast tier detection follows the active model`() {
        val models = listOf(
            CodexModelSummary(id = "gpt-5.2-codex", displayName = "GPT-5.2", isDefault = true, serviceTiers = listOf("standard", "fast")),
            CodexModelSummary(id = "gpt-5.2-mini", displayName = "Mini", isDefault = false, serviceTiers = listOf("standard")),
        )
        assertTrue(NewSessionLogic.codexModelAdvertisesFastTier("auto", models))
        assertTrue(NewSessionLogic.codexModelAdvertisesFastTier("gpt-5.2-codex", models))
        assertFalse(NewSessionLogic.codexModelAdvertisesFastTier("gpt-5.2-mini", models))
        assertFalse(NewSessionLogic.codexModelAdvertisesFastTier("auto", emptyList()))
    }

    @Test
    fun `draft sanitization coerces uncreatable agent and stale permission mode`() {
        val gemini = NewSessionLogic.sanitizeDraft(
            NewSessionForm(agent = "gemini", model = "gemini-2.5-pro", directory = "/repo"),
        )
        assertEquals("claude", gemini.agent)
        assertEquals("auto", gemini.model)
        assertEquals("/repo", gemini.directory)

        val badMode = NewSessionLogic.sanitizeDraft(
            NewSessionForm(agent = "codex", permissionMode = "bypassPermissions"),
        )
        assertEquals("default", badMode.permissionMode)

        val staleMode = NewSessionLogic.sanitizeDraft(
            NewSessionForm(agent = "codex", permissionMode = "safe-yolo"),
        )
        assertEquals("default", staleMode.permissionMode)
        assertEquals(listOf("default", "read-only", "autoReview", "yolo"), app.hapi.protocol.catalog.PermissionModes.forFlavor("codex").map { it.wireId })
        assertEquals("safe-yolo", NewSessionLogic.sanitizeDraft(NewSessionForm(agent = "kimi", permissionMode = "safe-yolo")).permissionMode)
    }

    @Test
    fun `launch preference capture maps the form and gates permissionMode on shared-mode flavors`() {
        // Claude is a shared-mode flavor: the picked mode is remembered.
        assertEquals(
            PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
            NewSessionLogic.launchPreferenceFrom(
                NewSessionForm(agent = "claude", model = "opus", effort = "high", permissionMode = "plan"),
            ),
        )
        // Grok renders the same native select but is NOT remembered.
        assertEquals(
            PreferredLaunchSettings(),
            NewSessionLogic.launchPreferenceFrom(
                NewSessionForm(agent = "grok", model = "auto", permissionMode = "plan"),
            ),
        )
        // The YOLO-toggle flavor (Berry) never carries a remembered mode either.
        assertEquals(
            PreferredLaunchSettings(),
            NewSessionLogic.launchPreferenceFrom(
                NewSessionForm(agent = "berry", yolo = true, permissionMode = "plan"),
            ),
        )
        // ★ Antigravity and Cursor are on the web's mode select since 2026-12-04 (batch 43): their mode is
        // remembered like every other select flavor's.
        assertEquals(
            PreferredLaunchSettings(permissionMode = "ask"),
            NewSessionLogic.launchPreferenceFrom(
                NewSessionForm(agent = "cursor", yolo = true, permissionMode = "ask"),
            ),
        )
        assertEquals(
            PreferredLaunchSettings(permissionMode = "plan"),
            NewSessionLogic.launchPreferenceFrom(
                NewSessionForm(agent = "agy", permissionMode = "plan"),
            ),
        )
        // Codex remembers its model/reasoning pair.
        assertEquals(
            PreferredLaunchSettings(model = "gpt-5.2-codex", modelReasoningEffort = "high", permissionMode = "read-only"),
            NewSessionLogic.launchPreferenceFrom(
                NewSessionForm(
                    agent = "codex",
                    model = "gpt-5.2-codex",
                    modelReasoningEffort = "high",
                    permissionMode = "read-only",
                ),
            ),
        )
    }

    @Test
    fun `resolve preferred launch settings validates static lists and coerces stale values`() {
        // Nothing stored → sentinels (shared-mode flavors resolve 'default').
        assertEquals(
            PreferredLaunchSettings(permissionMode = "default"),
            NewSessionLogic.resolvePreferredLaunchSettings("claude", null),
        )

        // Claude: a valid effort survives; a stale one falls back to the sentinel. Its model passes through
        // like every dynamic flavor's — the list is the hub's catalog's, and one the catalog dropped is kept and
        // offered as "no longer listed" (web `resolvePreferredLaunchSettings`).
        assertEquals(
            PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "claude",
                PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
            ),
        )
        assertEquals(
            PreferredLaunchSettings(model = "removed-model", permissionMode = "default"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "claude",
                PreferredLaunchSettings(model = "removed-model", effort = "ultra", permissionMode = "bogus"),
            ),
        )

        // Codex: the model comes from a dynamic machine catalog, so it passes
        // through untouched (the settled-catalog reconciliation re-validates);
        // a permission mode outside the launch list coerces to default.
        assertEquals(
            PreferredLaunchSettings(model = "gpt-5.2-codex", modelReasoningEffort = "high", permissionMode = "read-only"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "codex",
                PreferredLaunchSettings(model = "gpt-5.2-codex", modelReasoningEffort = "high", permissionMode = "read-only"),
            ),
        )
        assertEquals(
            PreferredLaunchSettings(model = "gpt-5.2-codex", permissionMode = "default"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "codex",
                PreferredLaunchSettings(model = "gpt-5.2-codex", permissionMode = "safe-yolo"),
            ),
        )

        // Opencode's reasoning effort drops `xhigh` (web parity); opencode is a
        // shared-mode flavor, so its mode resolves to the default.
        assertEquals(
            PreferredLaunchSettings(modelReasoningEffort = "default", permissionMode = "default"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "opencode",
                PreferredLaunchSettings(modelReasoningEffort = "xhigh"),
            ),
        )

        // Grok / Berry never resolve a remembered mode, even if one leaked in.
        assertEquals(
            PreferredLaunchSettings(),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "grok",
                PreferredLaunchSettings(permissionMode = "plan"),
            ),
        )
        assertEquals(
            PreferredLaunchSettings(),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "berry",
                PreferredLaunchSettings(permissionMode = "yolo"),
            ),
        )
        // ★ Cursor is on the web's mode select: a mode of its own catalog is remembered.
        assertEquals(
            PreferredLaunchSettings(permissionMode = "yolo"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "cursor",
                PreferredLaunchSettings(permissionMode = "yolo"),
            ),
        )
        // ★ Antigravity has no Default: nothing remembered, or a mode that left its catalog, is Request
        // Review (web `resolvePermissionModeForFlavor('default', 'agy')`); a mode of its catalog survives.
        assertEquals(
            PreferredLaunchSettings(permissionMode = "request-review"),
            NewSessionLogic.resolvePreferredLaunchSettings("agy", null),
        )
        assertEquals(
            PreferredLaunchSettings(permissionMode = "request-review"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "agy",
                PreferredLaunchSettings(permissionMode = "default"),
            ),
        )
        assertEquals(
            PreferredLaunchSettings(permissionMode = "plan"),
            NewSessionLogic.resolvePreferredLaunchSettings(
                "agy",
                PreferredLaunchSettings(permissionMode = "plan"),
            ),
        )
        assertEquals("default", NewSessionLogic.defaultPermissionMode("claude"))
        assertEquals("default", NewSessionLogic.defaultPermissionMode("cursor"))
        assertEquals("default", NewSessionLogic.defaultPermissionMode("pi"), "no launch modes: the word, never sent")
        assertEquals("request-review", NewSessionLogic.defaultPermissionMode("agy"))
    }

    /** ★ `resolvePermissionModeForFlavor` (`shared/src/peerSpawnDefaults.ts`): a permission intent onto a mode the flavor can launch with. */
    @Test
    fun `a permission intent is mapped onto the flavor's launchable mode`() {
        // A mode of the flavor's own stays.
        assertEquals("read-only", NewSessionLogic.resolvePermissionModeForFlavor("read-only", "codex"))
        assertEquals("plan", NewSessionLogic.resolvePermissionModeForFlavor("plan", "cursor"))
        assertEquals("autoReview", NewSessionLogic.resolvePermissionModeForFlavor("autoReview", "codex"))
        // Codex has no safe-yolo: that intent becomes its own YOLO.
        assertEquals("yolo", NewSessionLogic.resolvePermissionModeForFlavor("safe-yolo", "codex"))
        // The hub's stock yolo is each flavor's own YOLO.
        assertEquals("bypassPermissions", NewSessionLogic.resolvePermissionModeForFlavor("yolo", "claude"))
        assertEquals("always-proceed", NewSessionLogic.resolvePermissionModeForFlavor("yolo", "agy"))
        assertEquals("yolo", NewSessionLogic.resolvePermissionModeForFlavor("yolo", "cursor"))
        assertEquals("bypassPermissions", NewSessionLogic.resolvePermissionModeForFlavor("yolo", "grok"))
        assertEquals("safe-yolo", NewSessionLogic.resolvePermissionModeForFlavor("safe-yolo", "kimi"), "Codex has no safe-yolo; Kimi does, and it stays")
        // Anything else is Default — never a YOLO; Antigravity has none and takes Request Review; Pi launches with none.
        assertEquals("bypassPermissions", NewSessionLogic.resolvePermissionModeForFlavor("safe-yolo", "claude"), "Claude has no safe-yolo: the intent is its YOLO equivalent")
        assertEquals("default", NewSessionLogic.resolvePermissionModeForFlavor("read-only", "claude"))
        assertEquals("default", NewSessionLogic.resolvePermissionModeForFlavor("default", "codex"))
        assertEquals("request-review", NewSessionLogic.resolvePermissionModeForFlavor("default", "agy"))
        assertEquals("request-review", NewSessionLogic.resolvePermissionModeForFlavor("read-only", "agy"))
        assertEquals("default", NewSessionLogic.resolvePermissionModeForFlavor("yolo", "pi"))
        for (mode in listOf("yolo", "safe-yolo", "bypassPermissions", "always-proceed")) assertTrue(NewSessionLogic.isYoloStylePermissionMode(mode))
        assertFalse(NewSessionLogic.isYoloStylePermissionMode("plan"))
        // `seedNewSessionFromPeerSpawnDefaults`: the hub's agent, when this client can create it — else Claude.
        assertEquals("codex", NewSessionLogic.hubDefaultAgent(PeerSpawnDefaults(agent = "codex")))
        assertEquals("claude", NewSessionLogic.hubDefaultAgent(PeerSpawnDefaults(agent = "gemini")))
        assertEquals("claude", NewSessionLogic.hubDefaultAgent(PeerSpawnDefaults()))
        assertEquals("sonnet", NewSessionLogic.hubModelFor(PeerSpawnDefaults(models = mapOf("claude" to " sonnet ")), "claude"))
        assertNull(NewSessionLogic.hubModelFor(PeerSpawnDefaults(models = mapOf("claude" to "  ")), "claude"))
        assertNull(NewSessionLogic.hubModelFor(null, "claude"))
    }

    /** ★ With nothing remembered the hub's default permission mode is the one (web `hubMode`); a remembered one wins. */
    @Test
    fun `the hub's permission mode is the default one of its flavor`() {
        val hub = "yolo"
        assertEquals("bypassPermissions", NewSessionLogic.resolvePreferredLaunchSettings("claude", null, hub).permissionMode)
        assertEquals("always-proceed", NewSessionLogic.resolvePreferredLaunchSettings("agy", null, hub).permissionMode)
        assertEquals("yolo", NewSessionLogic.resolvePreferredLaunchSettings("cursor", null, hub).permissionMode)
        assertEquals("plan", NewSessionLogic.resolvePreferredLaunchSettings("claude", PreferredLaunchSettings(permissionMode = "plan"), hub).permissionMode)
        // A remembered mode that left the catalog falls back to Default, never to the hub's YOLO.
        assertEquals("default", NewSessionLogic.resolvePreferredLaunchSettings("claude", PreferredLaunchSettings(permissionMode = "read-only"), hub).permissionMode)
        // Grok and Berry are not shared-mode flavors: nothing is remembered or resolved for them.
        assertNull(NewSessionLogic.resolvePreferredLaunchSettings("grok", null, hub).permissionMode)
        assertNull(NewSessionLogic.resolvePreferredLaunchSettings("berry", null, hub).permissionMode)
    }

    fun `pre-slice drafts without cursorSelectedBase decode with the auto default`() {
        // Draft JSON written before the cursor base picker existed: the new
        // additive field must default instead of failing the restore.
        val legacy = HapiJson.decodeFromString(
            NewSessionForm.serializer(),
            """
            {"machineId":"m1","directory":"/repo","agent":"cursor","model":"sonic",
             "effort":"auto","modelReasoningEffort":"default","permissionMode":"default",
             "yolo":false,"sessionType":"simple","worktreeName":"",
             "serviceTier":"standard","collaborationMode":"default","copilotAgentMode":"interactive"}
            """.trimIndent(),
        )
        assertEquals("cursor", legacy.agent)
        assertEquals("sonic", legacy.model)
        assertEquals("auto", legacy.cursorSelectedBase)
    }
}

// ---------------------------------------------------------- view model flow --

class NewSessionViewModelTest {

    /**
     * VM scope on the test scheduler as FOREGROUND work: `advanceUntilIdle`
     * only advances background tasks alongside foreground ones, so a
     * `backgroundScope`-hosted VM would never run under pure virtual-time
     * control (needed for the debounce assertions).
     */
    private fun kotlinx.coroutines.test.TestScope.newVmScope(): CoroutineScope =
        CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))

    private fun kotlinx.coroutines.test.TestScope.buildViewModel(
        gateway: FakeGateway,
        machines: FakeMachineStore,
        prefs: FakePrefs,
        initialMachineId: String? = null,
        scope: CoroutineScope = newVmScope(),
        browserPrefs: DirectoryBrowserPrefs? = null,
        agyCatalogs: AgyCatalogAnnouncements? = null,
    ): NewSessionViewModel = NewSessionViewModel(
        gateway = gateway,
        machineStore = machines,
        prefs = prefs,
        scope = scope,
        initialMachineId = initialMachineId,
        browserPrefs = browserPrefs,
        agyCatalogs = agyCatalogs,
    )

    /** An announcements bus on the test scheduler, as `HubGraph` builds it on the hub's scope. */
    private fun kotlinx.coroutines.test.TestScope.agyAnnouncements(debounceMs: Long = 20): AgyCatalogAnnouncements =
        AgyCatalogAnnouncements(CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)), debounceMs)

    /** Lets the announcement's window close and the form's re-read land. */
    private fun kotlinx.coroutines.test.TestScope.settleAnnouncement(debounceMs: Long = 20) {
        advanceTimeBy(debounceMs + 1)
        runCurrent()
        advanceUntilIdle()
    }

    @Test
    fun `browser show-hidden restores from prefs and persists toggles`() = runTest {
        val gateway = FakeGateway().apply {
            entries = listOf(dir("hapi"))
        }
        val browserPrefs = FakeBrowserPrefs(stored = true)
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", homeDir = "/home/dev", workspaceRoots = listOf("/home/dev")))),
            FakePrefs(),
            browserPrefs = browserPrefs,
        )
        advanceUntilIdle()

        // Seeded from the persisted choice: the first listing includes hidden.
        vm.openDirectoryBrowser()
        advanceUntilIdle()
        assertTrue(vm.directoryBrowser.state.value.includeHidden)
        assertEquals(true, gateway.includeHiddenCalls.last())

        // Toggling persists the new choice and reloads with it.
        vm.directoryBrowser.setIncludeHidden(false)
        advanceUntilIdle()
        assertEquals(listOf(false), browserPrefs.writes)
        assertFalse(vm.directoryBrowser.state.value.includeHidden)
        assertEquals(false, gateway.includeHiddenCalls.last())

        // Reopen re-seeds from the just-persisted value (no reset to default).
        vm.directoryBrowser.close()
        vm.openDirectoryBrowser()
        advanceUntilIdle()
        assertFalse(vm.directoryBrowser.state.value.includeHidden)
        assertEquals(false, gateway.includeHiddenCalls.last())
    }

    @Test
    fun `directory autocomplete debounces, lists parent once and reuses the cache`() = runTest {
        val gateway = FakeGateway().apply {
            entries = listOf(dir("github"), dir("gists"), dir("go"))
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals("m1", vm.uiState.value.form.machineId)

        vm.setDirectory("/data/g")
        advanceTimeBy(100) // below the 250 ms debounce — no request yet
        assertEquals(0, gateway.listDirectoryCalls.size)
        vm.setDirectory("/data/gi")
        advanceUntilIdle()

        assertEquals(listOf("m1" to "/data"), gateway.listDirectoryCalls)
        assertEquals(listOf("/data/github", "/data/gists"), vm.uiState.value.suggestions)

        // Same parent, longer prefix: served from the cache — still one call.
        vm.setDirectory("/data/gith")
        advanceUntilIdle()
        assertEquals(1, gateway.listDirectoryCalls.size)
        assertEquals(listOf("/data/github"), vm.uiState.value.suggestions)

        // New parent → second listing.
        vm.setDirectory("/data/github/ha")
        advanceUntilIdle()
        assertEquals(listOf("m1" to "/data", "m1" to "/data/github"), gateway.listDirectoryCalls)

        // Existence probes rode the same debounce (one per settled input).
        assertEquals(
            listOf("/data/gi", "/data/gith", "/data/github/ha"),
            gateway.pathsExistCalls.map { it.second.single() },
        )
    }

    @Test
    fun `stale autocomplete response cannot replace newer suggestions`() = runTest {
        val gateway = FakeGateway()
        var staleContinuation: Continuation<MachineListDirectoryResponse>? = null
        gateway.listDirectoryHandler = { path, _ ->
            when (path) {
                "/old" -> suspendCoroutine { staleContinuation = it }
                "/new" -> MachineListDirectoryResponse(success = true, entries = listOf(dir("beta")))
                else -> MachineListDirectoryResponse(success = true, entries = emptyList())
            }
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setDirectory("/old/a")
        advanceTimeBy(250)
        runCurrent()
        assertNotNull(staleContinuation)

        vm.setDirectory("/new/b")
        advanceUntilIdle()
        assertEquals(listOf("/new/beta"), vm.uiState.value.suggestions)

        staleContinuation!!.resumeWith(
            Result.success(MachineListDirectoryResponse(success = true, entries = listOf(dir("alpha")))),
        )
        advanceUntilIdle()
        assertEquals(listOf("/new/beta"), vm.uiState.value.suggestions)
    }

    @Test
    fun `picking a suggestion suppresses the dropdown but keeps the exists probe`() = runTest {
        val gateway = FakeGateway().apply { entries = listOf(dir("github")) }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setDirectory("/data/gi")
        advanceUntilIdle()
        assertEquals(listOf("/data/github"), vm.uiState.value.suggestions)

        vm.pickSuggestion("/data/github")
        advanceUntilIdle()
        assertEquals(emptyList(), vm.uiState.value.suggestions)
        assertEquals("/data/github", vm.uiState.value.form.directory)
        assertEquals("/data/github", gateway.pathsExistCalls.last().second.single())
    }

    @Test
    fun `spawn success persists prefs, clears draft and emits the session id`() = runTest {
        val gateway = FakeGateway()
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(recentPaths = mapOf("m1" to listOf("/old"))),
        )
        val vmScope = newVmScope()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs, scope = vmScope)
        advanceUntilIdle()

        val spawnedIds = mutableListOf<String>()
        vmScope.launch { vm.spawned.collect(spawnedIds::add) }

        vm.setDirectory("/data/github/hapi")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)

        vm.create()
        advanceUntilIdle()

        assertEquals(listOf("s-new"), spawnedIds)
        assertEquals("m1", gateway.spawnCalls.single().first)
        assertEquals("/data/github/hapi", gateway.spawnCalls.single().second.directory)
        assertEquals("m1", prefs.stored.lastMachineId)
        assertEquals(listOf("/data/github/hapi", "/old"), prefs.stored.recentPaths["m1"])
        assertTrue(prefs.draftCleared)
        assertNull(prefs.draft)
    }

    @Test
    fun `spawn error lands inline and keeps the draft`() = runTest {
        val gateway = FakeGateway().apply {
            spawnResult = SpawnResponse(type = "error", message = "No runner")
        }
        val prefs = FakePrefs()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()

        vm.setDirectory("/repo")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()

        assertEquals("No runner", vm.uiState.value.spawnError)
        assertFalse(vm.uiState.value.isSpawning)
        assertFalse(prefs.draftCleared)
        assertNotNull(prefs.draft) // edits persisted for back-out
    }

    @Test
    fun `availability hides unavailable agents and falls back to the first available agent`() = runTest {
        val gateway = FakeGateway().apply {
            availabilityResult = AgentAvailabilityResponse(
                listOf(
                    AgentAvailabilityEntry(agent = "claude", available = false, reason = "not_found"),
                    AgentAvailabilityEntry(agent = "codex", available = true),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        assertEquals(listOf("codex"), vm.uiState.value.agents.map { it.value })
        assertEquals("codex", vm.uiState.value.form.agent)
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)
    }

    @Test
    fun `old runner availability failure blocks create and asks for upgrade`() = runTest {
        val gateway = FakeGateway().apply {
            availabilityThrows = ApiError(status = 409, code = "runner_upgrade_required", body = null)
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/repo")
        advanceUntilIdle()

        assertFalse(vm.uiState.value.canCreate)
        assertEquals(NewSessionStrings().runnerUpgradeRequired, vm.uiState.value.agentAvailabilityError)
        vm.create()
        advanceUntilIdle()
        assertEquals(NewSessionStrings().runnerUpgradeRequired, vm.uiState.value.spawnError)
        assertTrue(gateway.spawnCalls.isEmpty())
    }

    @Test
    fun `create relies on runner preflight without refreshing availability`() = runTest {
        val gateway = FakeGateway().apply {
            spawnResult = SpawnResponse(
                type = "error",
                message = "claude is not installed or is not on PATH",
                code = "agent_unavailable",
                agent = "claude",
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)

        val availabilityCallsBeforeCreate = gateway.availabilityCalls.size
        vm.create()
        advanceUntilIdle()

        assertEquals(NewSessionStrings().selectedAgentUnavailable, vm.uiState.value.spawnError)
        assertEquals(availabilityCallsBeforeCreate, gateway.availabilityCalls.size)
        assertEquals(1, gateway.spawnCalls.size)
    }

    @Test
    fun `outside workspace root is shown and refused before spawn`() = runTest {
        val gateway = FakeGateway().apply { outsideWorkspaceRoots = setOf("/outside/repo") }
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", workspaceRoots = listOf("/workspace")))),
            FakePrefs(),
        )
        advanceUntilIdle()
        vm.setDirectory("/outside/repo")
        advanceUntilIdle()

        assertFalse(vm.uiState.value.canCreate)
        assertTrue(vm.uiState.value.directoryStatus!!.isError)
        assertEquals(NewSessionStrings().directoryOutsideWorkspaceRoots, vm.uiState.value.directoryStatus?.message)
        vm.create()
        advanceUntilIdle()
        assertEquals(NewSessionStrings().directoryOutsideWorkspaceRoots, vm.uiState.value.spawnError)
        assertTrue(gateway.spawnCalls.isEmpty())
    }

    @Test
    fun `missing simple directory needs a second create tap`() = runTest {
        val gateway = FakeGateway().apply { existsAnswer = { false } }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setDirectory("/brand/new")
        advanceUntilIdle()
        assertEquals(
            NewSessionViewModel.MSG_DIRECTORY_MISSING,
            vm.uiState.value.directoryStatus?.message,
        )

        vm.create()
        advanceUntilIdle()
        assertEquals(0, gateway.spawnCalls.size)
        assertTrue(vm.uiState.value.confirmCreateDirectory)
        assertEquals(
            NewSessionViewModel.MSG_DIRECTORY_MISSING_CONFIRM,
            vm.uiState.value.directoryStatus?.message,
        )

        vm.create()
        advanceUntilIdle()
        assertEquals(1, gateway.spawnCalls.size)
    }

    @Test
    fun `missing worktree directory blocks the spawn`() = runTest {
        val gateway = FakeGateway().apply { existsAnswer = { false } }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setSessionType(SESSION_TYPE_WORKTREE)
        vm.setDirectory("/missing/repo")
        advanceUntilIdle()

        val state = vm.uiState.value
        assertEquals(NewSessionViewModel.MSG_WORKTREE_MISSING, state.directoryStatus?.message)
        assertTrue(state.directoryStatus!!.isError)
        assertFalse(state.canCreate)

        vm.create() // canCreate=false, but a direct call must still refuse
        advanceUntilIdle()
        assertEquals(0, gateway.spawnCalls.size)
        assertEquals(NewSessionViewModel.MSG_WORKTREE_MISSING, vm.uiState.value.spawnError)
    }

    @Test
    fun `invalid worktree name blocks create`() = runTest {
        val gateway = FakeGateway()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setDirectory("/repo")
        vm.setSessionType(SESSION_TYPE_WORKTREE)
        vm.setWorktreeName("!!!")
        advanceUntilIdle()

        assertNotNull(vm.uiState.value.worktreeNameError)
        assertFalse(vm.uiState.value.canCreate)
        vm.create()
        advanceUntilIdle()
        assertEquals(0, gateway.spawnCalls.size)
    }

    @Test
    fun `machine preselect prefers last used and seeds the recent path`() = runTest {
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                lastMachineId = "m2",
                recentPaths = mapOf("m2" to listOf("/work/repo")),
            ),
        )
        val vm = buildViewModel(
            FakeGateway(),
            FakeMachineStore(listOf(machine("m1"), machine("m2"))),
            prefs,
        )
        advanceUntilIdle()

        assertEquals("m2", vm.uiState.value.form.machineId)
        assertEquals("/work/repo", vm.uiState.value.form.directory)
        assertEquals(listOf("/work/repo"), vm.uiState.value.recentPaths)
    }

    @Test
    fun `default directory uses valid recent path then workspace root or home`() = runTest {
        val gateway = FakeGateway().apply { outsideWorkspaceRoots = setOf("/outside") }
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                recentPaths = mapOf("m1" to listOf("/outside", "/workspace/recent")),
            ),
        )
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", homeDir = "/home/dev", workspaceRoots = listOf("/workspace")))),
            prefs,
        )
        advanceUntilIdle()
        assertEquals("/workspace/recent", vm.uiState.value.form.directory)

        val homeVm = buildViewModel(
            FakeGateway(),
            FakeMachineStore(listOf(machine("home", homeDir = "/home/dev"))),
            FakePrefs(),
        )
        advanceUntilIdle()
        assertEquals("/home/dev", homeVm.uiState.value.form.directory)
        homeVm.openDirectoryBrowser()
        advanceUntilIdle()
        // The web's `/browse` lists workspace roots only: a machine that reports none (its home is the form's default all
        // the same) is not browsable there.
        assertTrue(homeVm.directoryBrowser.state.value.roots.isEmpty())
        assertFalse(homeVm.directoryBrowser.state.value.hasRoots)
        assertEquals("", homeVm.directoryBrowser.state.value.path)
    }

    @Test
    fun `directory picker stays within roots and forwards hidden toggle`() = runTest {
        val gateway = FakeGateway().apply { entries = listOf(dir("repo"), dir("archive")) }
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", workspaceRoots = listOf("/workspace", "/other")))),
            FakePrefs(),
        )
        advanceUntilIdle()

        vm.openDirectoryBrowser()
        advanceUntilIdle()
        assertEquals("/workspace", vm.directoryBrowser.state.value.path)
        val callsBeforeEscape = gateway.listDirectoryCalls.size
        vm.directoryBrowser.navigate("/workspace-other")
        advanceUntilIdle()
        assertEquals(callsBeforeEscape, gateway.listDirectoryCalls.size)

        vm.directoryBrowser.navigateEntry("repo")
        advanceUntilIdle()
        assertEquals("/workspace/repo", vm.directoryBrowser.state.value.path)
        assertTrue(vm.directoryBrowser.state.value.canGoUp)
        vm.directoryBrowser.setIncludeHidden(true)
        advanceUntilIdle()
        assertTrue(gateway.includeHiddenCalls.last())
        vm.directoryBrowser.navigateUp()
        advanceUntilIdle()
        assertEquals("/workspace", vm.directoryBrowser.state.value.path)
        vm.startFromBrowsedDirectory()
        advanceUntilIdle()
        assertFalse(vm.directoryBrowser.state.value.open)
        assertEquals("/workspace", vm.uiState.value.form.directory)
        assertEquals("m1", vm.uiState.value.form.machineId)
    }

    /** The page's button is the web's `browse.startSession`: back on the form with the open folder, on the machine it is on. */
    @Test
    fun `the browse page takes the open folder back to the form on the machine it is on`() = runTest {
        val gateway = FakeGateway().apply { entries = listOf(dir("repo")) }
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", workspaceRoots = listOf("/one")), machine("m2", workspaceRoots = listOf("/two/a", "/two/b")))),
            FakePrefs(),
        )
        advanceUntilIdle()
        assertEquals("m1", vm.uiState.value.form.machineId)

        vm.openDirectoryBrowser()
        advanceUntilIdle()
        assertEquals("/one", vm.directoryBrowser.state.value.path)
        assertEquals("m1" to "/one", gateway.listDirectoryCalls.last())

        vm.directoryBrowser.selectMachine("m2")
        advanceUntilIdle()
        assertEquals("/two/a", vm.directoryBrowser.state.value.path)
        assertEquals("m2" to "/two/a", gateway.listDirectoryCalls.last())
        assertEquals("m1", vm.uiState.value.form.machineId, "the form does not follow until the page's button")

        vm.directoryBrowser.navigateEntry("repo")
        advanceUntilIdle()
        vm.startFromBrowsedDirectory()
        advanceUntilIdle()
        assertFalse(vm.directoryBrowser.state.value.open)
        assertEquals("m2", vm.uiState.value.form.machineId)
        assertEquals("/two/a/repo", vm.uiState.value.form.directory)
    }

    /** A machine that reports no workspace root: the page says so and opens no folder (the web's `browse.noRoot*`); the form stays. */
    @Test
    fun `a machine without workspace roots opens the page with no folder`() = runTest {
        val gateway = FakeGateway()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1", homeDir = "/home/dev"))), FakePrefs())
        advanceUntilIdle()
        val formBefore = vm.uiState.value.form
        vm.openDirectoryBrowser()
        advanceUntilIdle()
        assertTrue(vm.directoryBrowser.state.value.open)
        assertEquals("m1", vm.directoryBrowser.state.value.machineId)
        assertFalse(vm.directoryBrowser.state.value.hasRoots)
        assertEquals("", vm.directoryBrowser.state.value.path)
        vm.startFromBrowsedDirectory()
        advanceUntilIdle()
        assertTrue(vm.directoryBrowser.state.value.open, "with no folder open the button has nothing to take back")
        assertEquals(formBefore, vm.uiState.value.form)
    }

    @Test
    fun `restored draft survives and initial machine mismatch clears it`() = runTest {
        val draft = NewSessionForm(
            machineId = "m1",
            directory = "/drafted",
            agent = "codex",
            permissionMode = "yolo",
            sessionType = SESSION_TYPE_WORKTREE,
            worktreeName = "wip",
        )
        val vm = buildViewModel(
            FakeGateway(),
            FakeMachineStore(listOf(machine("m1"))),
            FakePrefs(draft = draft),
        )
        advanceUntilIdle()
        val form = vm.uiState.value.form
        assertEquals("/drafted", form.directory)
        assertEquals("codex", form.agent)
        assertEquals("yolo", form.permissionMode)
        assertEquals("wip", form.worktreeName)

        // A different preselected machine invalidates the draft (web parity).
        val prefs2 = FakePrefs(draft = draft.copy(machineId = "m1"))
        val vm2 = buildViewModel(
            FakeGateway(),
            FakeMachineStore(listOf(machine("m1"), machine("m9"))),
            prefs2,
            initialMachineId = "m9",
        )
        advanceUntilIdle()
        assertEquals("m9", vm2.uiState.value.form.machineId)
        assertEquals("", vm2.uiState.value.form.directory)
    }

    @Test
    fun `codex models load reconciles stale selections and unsupported runner hides picker`() = runTest {
        val gateway = FakeGateway().apply {
            codexResult = CodexModelsResponse(
                success = true,
                models = listOf(
                    CodexModelSummary(
                        id = "gpt-5.2-codex",
                        displayName = "GPT-5.2 Codex",
                        isDefault = true,
                        supportedReasoningEfforts = listOf("low", "medium", "high"),
                        serviceTiers = listOf("standard"),
                    ),
                ),
            )
        }
        val draft = NewSessionForm(
            machineId = "m1",
            agent = "codex",
            model = "removed-model",
            modelReasoningEffort = "xhigh",
            serviceTier = "fast",
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(draft = draft))
        advanceUntilIdle()

        assertEquals(listOf("m1"), gateway.codexCalls)
        val state = vm.uiState.value
        assertEquals("auto", state.form.model)
        assertEquals("default", state.form.modelReasoningEffort)
        assertEquals("standard", state.form.serviceTier)
        assertEquals(
            listOf("auto", "gpt-5.2-codex"),
            state.modelOptions!!.map { it.value },
        )
        assertEquals(
            listOf("default", "low", "medium", "high"),
            state.reasoningEffortOptions!!.map { it.value },
        )
        assertFalse(state.showFastMode)

        // Old runner: rpc_target_missing hides the codex model picker.
        val unsupported = FakeGateway().apply {
            codexThrows = ApiError(status = 503, code = "rpc_target_missing", body = null)
        }
        val vm2 = buildViewModel(unsupported, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm2.setAgent("codex")
        advanceUntilIdle()
        assertNull(vm2.uiState.value.modelOptions)
        assertNull(vm2.uiState.value.reasoningEffortOptions)
    }

    @Test
    fun `grok auto gate disables the option, resets selection and shows hint when unsupported`() = runTest {
        val gateway = FakeGateway().apply {
            grokResult = GrokModelsResponse(success = true, autoPermissionModeSupported = false)
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1", homeDir = "/home/dev"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("grok")
        vm.setPermissionMode("auto")
        advanceUntilIdle()

        // Probe fires once for the seeded, existing directory.
        assertEquals(listOf("m1" to "/home/dev"), gateway.grokCalls)
        val state = vm.uiState.value
        val options = (state.permission as PermissionUi.NativeSelect).options
        assertEquals(listOf("default", "auto", "plan", "bypassPermissions"), options.map { it.value })
        val auto = options.single { it.value == "auto" }
        assertFalse(auto.enabled)
        assertEquals("Auto (unavailable)", auto.label)
        assertTrue(options.filter { it.value != "auto" }.all { it.enabled })
        assertTrue(state.grokAutoUnavailable)
        // The `auto` selection the user made before the probe landed is reset.
        assertEquals("default", state.form.permissionMode)

        // A new directory re-probes: the capability is cwd-scoped.
        vm.setDirectory("/home/dev/proj")
        advanceUntilIdle()
        assertEquals(listOf("m1" to "/home/dev", "m1" to "/home/dev/proj"), gateway.grokCalls)
    }

    @Test
    fun `grok auto stays available when supported, unknown, failed or falsy payload`() = runTest {
        fun vmWith(result: GrokModelsResponse, failure: Exception? = null): Pair<NewSessionViewModel, FakeGateway> {
            val gateway = FakeGateway().apply {
                grokResult = result
                grokThrows = failure
            }
            val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1", homeDir = "/home/dev"))), FakePrefs())
            return vm to gateway
        }

        for ((label, result, failure) in listOf(
            Triple("supported", GrokModelsResponse(success = true, autoPermissionModeSupported = true), null as Exception?),
            // Field omitted: only a literal false gates (web `=== false`).
            Triple("omitted", GrokModelsResponse(success = true), null),
            Triple("falsy payload", GrokModelsResponse(success = false), null),
            Triple("probe failure", GrokModelsResponse(success = true), RuntimeException("probe boom")),
        )) {
            val (vm, gateway) = vmWith(result, failure)
            advanceUntilIdle()
            vm.setAgent("grok")
            vm.setPermissionMode("auto")
            advanceUntilIdle()

            assertEquals(listOf("m1" to "/home/dev"), gateway.grokCalls, label)
            val state = vm.uiState.value
            val auto = (state.permission as PermissionUi.NativeSelect).options.single { it.value == "auto" }
            assertTrue(auto.enabled, label)
            assertEquals("Auto", auto.label, label)
            assertFalse(state.grokAutoUnavailable, label)
            assertEquals("auto", state.form.permissionMode, label)
        }
    }

    @Test
    fun `grok probe is gated on agent and existing directory, claude auto never gates`() = runTest {
        // Default claude agent with an existing directory: no probe, and the
        // claude Auto option (same wire value) stays fully available.
        val gateway = FakeGateway()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1", homeDir = "/home/dev"))), FakePrefs())
        advanceUntilIdle()
        vm.setPermissionMode("auto")
        advanceUntilIdle()
        assertEquals(emptyList(), gateway.grokCalls)
        val claudeState = vm.uiState.value
        val claudeAuto = (claudeState.permission as PermissionUi.NativeSelect).options.single { it.value == "auto" }
        assertTrue(claudeAuto.enabled)
        assertFalse(claudeState.grokAutoUnavailable)
        assertEquals("auto", claudeState.form.permissionMode)

        // Grok on a non-existent directory: positive-existence gate blocks the probe.
        val missing = FakeGateway().apply { existsAnswer = { false } }
        val vm2 = buildViewModel(missing, FakeMachineStore(listOf(machine("m1", homeDir = "/gone"))), FakePrefs())
        advanceUntilIdle()
        vm2.setAgent("grok")
        advanceUntilIdle()
        assertEquals(emptyList(), missing.grokCalls)
        val missingState = vm2.uiState.value
        assertTrue((missingState.permission as PermissionUi.NativeSelect).options.single { it.value == "auto" }.enabled)
        assertFalse(missingState.grokAutoUnavailable)
    }

    @Test
    fun `agent switch resets dependent options but keeps yolo`() = runTest {
        val vm = buildViewModel(FakeGateway(), FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setYolo(true)
        vm.setModel("opus")
        vm.setEffort("high")
        vm.setAgent("codex")
        advanceUntilIdle()

        val form = vm.uiState.value.form
        assertEquals("codex", form.agent)
        assertEquals("auto", form.model)
        assertEquals("auto", form.effort)
        assertEquals("default", form.permissionMode)
        assertTrue(form.yolo)
        assertTrue(vm.uiState.value.permission is PermissionUi.NativeSelect)

        vm.setAgent("pi")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.permission is PermissionUi.Managed)

        vm.setAgent("dsh")
        advanceUntilIdle()
        val dshSelect = vm.uiState.value.permission
        assertTrue(dshSelect is PermissionUi.NativeSelect)
        assertEquals(
            listOf("default", "read-only", "safe-yolo", "yolo"),
            (dshSelect as PermissionUi.NativeSelect).options.map { it.value },
        )

        // Hermes shares the codex-family native select but with its own
        // (edit-approval only) mode list — no read-only row.
        vm.setAgent("hermes")
        advanceUntilIdle()
        val hermesSelect = vm.uiState.value.permission
        assertTrue(hermesSelect is PermissionUi.NativeSelect)
        assertEquals(
            listOf("default", "safe-yolo", "yolo"),
            (hermesSelect as PermissionUi.NativeSelect).options.map { it.value },
        )

        // ZCode shares the codex-family native select with the full four-mode
        // list (mapped onto the bridge's ZCODE_ACP_MODE axis).
        vm.setAgent("zcode")
        advanceUntilIdle()
        val zcodeSelect = vm.uiState.value.permission
        assertTrue(zcodeSelect is PermissionUi.NativeSelect)
        assertEquals(
            listOf("default", "read-only", "safe-yolo", "yolo"),
            (zcodeSelect as PermissionUi.NativeSelect).options.map { it.value },
        )

        // Berry is the one flavor still on the YOLO toggle (web parity), with
        // the native yolo mode as its label.
        vm.setAgent("berry")
        advanceUntilIdle()
        val berryToggle = vm.uiState.value.permission
        assertTrue(berryToggle is PermissionUi.YoloToggle)
        assertEquals("Yolo", (berryToggle as PermissionUi.YoloToggle).nativeModeLabel)

        vm.setAgent("claude")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.permission is PermissionUi.NativeSelect)

        // ★ Antigravity and Cursor are on the web's mode select too (2026-12-04, batch 43: the app still had
        // the YOLO toggle for them and sent `yolo` where the web sends `permissionMode`). Antigravity has no
        // Default: its form starts on Request Review.
        vm.setAgent("cursor")
        advanceUntilIdle()
        val cursorSelect = vm.uiState.value.permission
        assertTrue(cursorSelect is PermissionUi.NativeSelect)
        assertEquals(
            listOf("default", "plan", "ask", "debug", "autoReview", "yolo"),
            (cursorSelect as PermissionUi.NativeSelect).options.map { it.value },
        )
        assertEquals("default", vm.uiState.value.form.permissionMode)
        vm.setAgent("agy")
        advanceUntilIdle()
        val agySelect = vm.uiState.value.permission
        assertTrue(agySelect is PermissionUi.NativeSelect)
        assertEquals(
            listOf("Request Review", "Accept Edits", "Plan Mode", "Always Proceed"),
            (agySelect as PermissionUi.NativeSelect).options.map { it.label },
        )
        assertEquals("request-review", vm.uiState.value.form.permissionMode, "Antigravity's form starts on Request Review, never on a mode it lacks")
    }

    /** ★ The same without a machine (nothing is remembered then): the flavor's own default still holds. */
    @Test
    fun `antigravity starts on request review without a machine too`() = runTest {
        val vm = buildViewModel(FakeGateway(), FakeMachineStore(emptyList()), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("agy")
        advanceUntilIdle()
        assertEquals("request-review", vm.uiState.value.form.permissionMode)
        assertEquals("request-review", NewSessionLogic.buildSpawnRequest(vm.uiState.value.form, codexFastTierVisible = false).permissionMode)
        // And a form that somehow carries a mode Antigravity lacks sends Request Review, not that mode.
        val fixed = NewSessionLogic.buildSpawnRequest(vm.uiState.value.form.copy(permissionMode = "default"), codexFastTierVisible = false)
        assertEquals("request-review", fixed.permissionMode)
        assertNull(fixed.yolo, "no `yolo` for a select flavor")
    }

    @Test
    fun `spawn success remembers launch settings for the machine and agent dimension`() = runTest {
        val gateway = FakeGateway()
        val prefs = FakePrefs()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()

        vm.setModel("opus")
        vm.setEffort("high")
        vm.setPermissionMode("plan")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()

        assertEquals(
            mapOf(
                "m1" to mapOf(
                    "claude" to PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
                ),
            ),
            prefs.stored.launchSettings,
        )
    }

    @Test
    fun `remembered launch settings prefill a fresh form`() = runTest {
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf(
                    "m1" to mapOf(
                        "claude" to PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
                    ),
                ),
            ),
        )
        val vm = buildViewModel(FakeGateway(), FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()

        val form = vm.uiState.value.form
        assertEquals("m1", form.machineId)
        assertEquals("opus", form.model)
        assertEquals("high", form.effort)
        assertEquals("plan", form.permissionMode)
    }

    @Test
    fun `switching machine or agent re-applies each dimension's remembered defaults`() = runTest {
        val gateway = FakeGateway().apply {
            // Catalog contains the remembered codex model, so the settled
            // catalog keeps it (an empty catalog would reconcile to auto).
            codexResult = CodexModelsResponse(
                success = true,
                models = listOf(
                    CodexModelSummary(
                        id = "gpt-5.2-codex",
                        displayName = "GPT-5.2 Codex",
                        isDefault = true,
                        supportedReasoningEfforts = listOf("low", "medium", "high"),
                        serviceTiers = listOf("standard"),
                    ),
                ),
            )
        }
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf(
                    "m1" to mapOf(
                        "claude" to PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
                        "codex" to PreferredLaunchSettings(
                            model = "gpt-5.2-codex",
                            modelReasoningEffort = "high",
                            permissionMode = "read-only",
                        ),
                    ),
                ),
            ),
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"), machine("m2"))), prefs)
        advanceUntilIdle()

        // Fresh form, m1 preselected → the m1×claude defaults prefill.
        assertEquals("opus", vm.uiState.value.form.model)
        assertEquals("high", vm.uiState.value.form.effort)
        assertEquals("plan", vm.uiState.value.form.permissionMode)

        // Agent dimension: codex on m1 recalls its own model/effort/mode.
        vm.setAgent("codex")
        advanceUntilIdle()
        val codexForm = vm.uiState.value.form
        assertEquals("gpt-5.2-codex", codexForm.model)
        assertEquals("high", codexForm.modelReasoningEffort)
        assertEquals("read-only", codexForm.permissionMode)
        assertEquals("auto", codexForm.effort)

        // Machine dimension: m2 has nothing remembered → sentinels.
        vm.setMachine("m2")
        advanceUntilIdle()
        val m2Form = vm.uiState.value.form
        assertEquals("auto", m2Form.model)
        assertEquals("default", m2Form.modelReasoningEffort)
        assertEquals("default", m2Form.permissionMode)

        // Switching back to m1 recalls the m1×codex defaults again.
        vm.setMachine("m1")
        advanceUntilIdle()
        assertEquals("gpt-5.2-codex", vm.uiState.value.form.model)
        assertEquals("read-only", vm.uiState.value.form.permissionMode)

        // Grok is a native-select flavor but never remembers a mode: even a
        // leaked stored entry leaves the reset default in place.
        vm.setAgent("grok")
        advanceUntilIdle()
        assertEquals("auto", vm.uiState.value.form.model)
        assertEquals("default", vm.uiState.value.form.permissionMode)
    }

    @Test
    fun `restored draft wins over remembered launch settings until the user switches`() = runTest {
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf(
                    "m1" to mapOf(
                        "claude" to PreferredLaunchSettings(model = "opus", effort = "high", permissionMode = "plan"),
                    ),
                ),
            ),
            draft = NewSessionForm(
                machineId = "m1",
                directory = "/wip",
                agent = "claude",
                model = "sonnet",
                effort = "low",
                permissionMode = "acceptEdits",
            ),
        )
        val vm = buildViewModel(FakeGateway(), FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()

        // The draft's in-progress selections are not clobbered by prefs.
        val form = vm.uiState.value.form
        assertEquals("sonnet", form.model)
        assertEquals("low", form.effort)
        assertEquals("acceptEdits", form.permissionMode)

        // First user agent switch drops the draft protection → sentinels
        // (nothing remembered for m1×grok), not the draft's stale values.
        vm.setAgent("grok")
        advanceUntilIdle()
        assertEquals("auto", vm.uiState.value.form.model)
        assertEquals("default", vm.uiState.value.form.permissionMode)
    }

    // -------------------------------------------------- flavor model pickers --

    private fun agySuccess(vararg models: AgyModelSummary, warning: String? = null) =
        AgyModelsResponse(
            success = true,
            availableModels = models.toList(),
            currentModelId = null,
            error = warning,
        )

    @Test
    fun `agy catalog renders rows, keeps picked unlisted models and spends refresh on retry`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(
                agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = "Gemini 3.7 Flash (High)")),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals(0, gateway.agyCalls.size) // machine-scoped gate: claude fetches nothing

        vm.setAgent("agy")
        advanceUntilIdle()
        assertEquals(listOf("m1" to false), gateway.agyCalls)
        val ready = vm.uiState.value.agy
        assertTrue(ready is AgyUi.Ready)
        assertEquals(listOf("auto", "gemini-3.7-flash-high"), ready.options.map { it.value })
        assertEquals("Gemini 3.7 Flash (High)", ready.options[1].label)
        assertEquals("auto", ready.selected)
        assertNull(ready.warning)

        vm.setModel("gemini-3.6-flash-low") // picked by the user
        advanceUntilIdle()

        // Catalog swap drops the picked model — Retry refetches with refresh.
        gateway.agyResults = mutableListOf(agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = "Gemini 3.7 Flash (High)")))
        vm.retryAgyModels()
        advanceUntilIdle()
        assertEquals(listOf("m1" to false, "m1" to true), gateway.agyCalls)
        val kept = vm.uiState.value.agy
        assertTrue(kept is AgyUi.Ready)
        // Synthetic "(no longer listed)" row keeps the picked selection visible.
        assertEquals("gemini-3.6-flash-low", kept.selected)
        assertEquals(
            listOf("auto", "gemini-3.6-flash-low", "gemini-3.7-flash-high"),
            kept.options.map { it.value },
        )
        assertEquals("Gemini 3.6 Flash (Low) (no longer listed)", kept.options[1].label)
    }

    @Test
    fun `agy auth failure renders the error wall and Retry recovers`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(
                AgyModelsResponse(success = false, error = "Please run agy to sign in"),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("agy")
        advanceUntilIdle()
        val error = vm.uiState.value.agy
        assertTrue(error is AgyUi.Error)
        assertEquals("Please run agy to sign in", error.message)

        gateway.agyResults = mutableListOf(
            agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null), warning = "stale sign-in"),
        )
        vm.retryAgyModels()
        advanceUntilIdle()
        val ready = vm.uiState.value.agy
        assertTrue(ready is AgyUi.Ready)
        assertEquals("stale sign-in", ready.warning) // amber banner over a usable list

        gateway.agyResults = mutableListOf(agySuccess())
        vm.retryAgyModels()
        advanceUntilIdle()
        assertTrue(vm.uiState.value.agy is AgyUi.NoModels)
    }

    @Test
    fun `agy draft restore reconciles an unpicked stale selection to default`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null)))
        }
        val prefs = FakePrefs(
            draft = NewSessionForm(machineId = "m1", directory = "/repo", agent = "agy", model = "stale-model"),
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        // Restored selection is NOT user-picked: the catalog reconcile drops it.
        assertEquals("auto", vm.uiState.value.form.model)
        val ready = vm.uiState.value.agy
        assertTrue(ready is AgyUi.Ready)
        assertEquals("auto", ready.selected)
    }

    // ---------------------------------- machine's agy catalog announcements --

    @Test
    fun `a machine announcement re-reads the open agy catalog and leaves the pick alone`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null)))
        }
        val announcements = agyAnnouncements()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), agyCatalogs = announcements)
        advanceUntilIdle()
        vm.setAgent("agy")
        advanceUntilIdle()
        assertEquals(listOf("m1" to false), gateway.agyCalls)

        // The user's pick, then the machine publishes a newer listing (web `machine-agy-models-updated`).
        vm.setModel("gemini-3.7-flash-high")
        advanceUntilIdle()
        gateway.agyResults = mutableListOf(
            agySuccess(AgyModelSummary(modelId = "gemini-3.8-flash-high", name = "Gemini 3.8 Flash (High)")),
        )
        announcements.announce("m1")
        settleAnnouncement()

        // The rows came again, without the cache skip and without a retry's flag…
        assertEquals(listOf("m1" to false, "m1" to false), gateway.agyCalls)
        assertFalse((vm.uiState.value.agy as AgyUi.Ready).fetching)
        val ready = vm.uiState.value.agy
        assertTrue(ready is AgyUi.Ready)
        assertEquals(listOf("auto", "gemini-3.7-flash-high", "gemini-3.8-flash-high"), ready.options.map { it.value })
        // …and the pick did not move: the model the catalog no longer lists stays selected.
        assertEquals("gemini-3.7-flash-high", ready.selected)
        assertEquals("gemini-3.7-flash-high", vm.uiState.value.form.model)
    }

    @Test
    fun `an announcement for another machine asks for nothing`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null)))
        }
        val announcements = agyAnnouncements()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), agyCatalogs = announcements)
        advanceUntilIdle()
        vm.setAgent("agy")
        advanceUntilIdle()
        assertEquals(listOf("m1" to false), gateway.agyCalls)

        announcements.announce("m2")
        settleAnnouncement()

        assertEquals(listOf("m1" to false), gateway.agyCalls)
    }

    @Test
    fun `an announcement heard while the form is not on agy asks for nothing`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null)))
        }
        val announcements = agyAnnouncements()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), agyCatalogs = announcements)
        advanceUntilIdle()
        // Claude is the form's agent: no agy picker is open, so no catalog is held.
        assertTrue(vm.uiState.value.agy is AgyUi.Hidden)
        announcements.announce("m1")
        settleAnnouncement()
        assertEquals(emptyList(), gateway.agyCalls)

        // A gap reads every catalog its holders show — still none here.
        announcements.announceAll()
        settleAnnouncement()
        assertEquals(emptyList(), gateway.agyCalls)
    }

    @Test
    fun `a gap reads the open catalog of the picked machine`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(
                agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null)),
                agySuccess(AgyModelSummary(modelId = "gemini-3.8-flash-high", name = null)),
            )
        }
        val announcements = agyAnnouncements()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), agyCatalogs = announcements)
        advanceUntilIdle()
        vm.setAgent("agy")
        advanceUntilIdle()
        assertEquals(listOf("m1" to false), gateway.agyCalls)

        announcements.announceAll()
        settleAnnouncement()

        assertEquals(listOf("m1" to false, "m1" to false), gateway.agyCalls)
        val ready = vm.uiState.value.agy
        assertTrue(ready is AgyUi.Ready)
        assertEquals(listOf("auto", "gemini-3.8-flash-high"), ready.options.map { it.value })
    }

    @Test
    fun `an announcement read that fails keeps the rows in hand`() = runTest {
        val gateway = FakeGateway().apply {
            agyResults = mutableListOf(agySuccess(AgyModelSummary(modelId = "gemini-3.7-flash-high", name = null)))
        }
        val announcements = agyAnnouncements()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), agyCatalogs = announcements)
        advanceUntilIdle()
        vm.setAgent("agy")
        advanceUntilIdle()

        gateway.agyResults = mutableListOf(AgyModelsResponse(success = false, error = "hub said no"))
        announcements.announce("m1")
        settleAnnouncement()

        // A failed re-read is not an error wall over a catalog that is showing.
        val ready = vm.uiState.value.agy
        assertTrue(ready is AgyUi.Ready)
        assertEquals(listOf("auto", "gemini-3.7-flash-high"), ready.options.map { it.value })
    }

    @Test
    fun `grok coerces unsupported auto permission, disables the row and reconciles efforts`() = runTest {
        val gateway = FakeGateway().apply {
            grokResults = mutableListOf(
                GrokModelsResponse(
                    success = true,
                    availableModels = listOf(
                        GrokModelSummary(
                            modelId = "grok-4",
                            name = "Grok 4",
                            reasoningEfforts = listOf(GrokReasoningEffortOption(value = "low"), GrokReasoningEffortOption(value = "high")),
                        ),
                    ),
                    currentModelId = null,
                    autoPermissionModeSupported = false,
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("grok")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertEquals(listOf("m1" to "/repo"), gateway.grokCalls)
        assertEquals(
            listOf(OptionItem("auto", "Default"), OptionItem("grok-4", "Grok 4")),
            vm.uiState.value.modelOptions,
        )

        // Click-time guard: the machine proved Auto unsupported → default.
        vm.setPermissionMode("auto")
        runCurrent()
        assertEquals("default", vm.uiState.value.form.permissionMode)
        val permission = vm.uiState.value.permission
        assertTrue(permission is PermissionUi.NativeSelect)
        assertEquals(setOf("auto"), permission.disabledValues)
        assertTrue(permission.options.first { it.value == "auto" }.label.endsWith("(unavailable)"))
        assertFalse(permission.options.first { it.value == "auto" }.enabled)
        assertEquals("Grok did not enable Auto permissions for this account or CLI build.", permission.hint)

        // A ready catalog with permissionMode=auto coerces on arrival too.
        vm.setDirectory("/repo2")
        advanceUntilIdle()
        assertEquals("default", vm.uiState.value.form.permissionMode)

        // Effort off the effective model's advertised list resets on refetch.
        vm.setModel("grok-4")
        vm.setEffort("medium") // not in [auto, low, high]
        vm.setDirectory("/repo3")
        advanceUntilIdle()
        assertEquals("auto", vm.uiState.value.form.effort)
        // The advertised list drives the rendered options.
        assertEquals(
            listOf("auto", "low", "high"),
            vm.uiState.value.effortOptions?.map { it.value },
        )
    }

    @Test
    fun `opencode adopts the backend default, keeps explicit Default and validates effort against variants`() = runTest {
        val gateway = FakeGateway().apply {
            opencodeModelsResults = mutableListOf(
                OpencodeModelsResponse(
                    success = true,
                    availableModels = listOf(
                        OpencodeModelSummary(modelId = "a-model", name = null),
                        OpencodeModelSummary(modelId = "b-model", name = null),
                    ),
                    currentModelId = "b-model",
                ),
            )
            opencodeVariantsResults = mutableListOf(
                OpencodeModelVariantsResponse(
                    success = true,
                    variants = mapOf("a-model" to listOf("a-low"), "b-model" to emptyList()),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("opencode")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertEquals(listOf("m1" to "/repo"), gateway.opencodeModelsCalls)
        assertEquals(listOf("m1"), gateway.opencodeVariantsCalls.map { it.first })

        // Uninitialized selection adopts the backend default row.
        assertEquals("b-model", vm.uiState.value.form.model)
        val ready = vm.uiState.value.opencode
        assertTrue(ready is OpencodeUi.Ready)
        assertEquals(listOf("auto", "a-model", "b-model"), ready.options.map { it.value })
        assertEquals("b-model (Default)", ready.options[2].label) // (default) annotation
        assertEquals("b-model", ready.selected)

        // Explicit Default is a settled choice — a refetch must not re-adopt.
        vm.setModel("auto")
        gateway.opencodeModelsResults = mutableListOf(
            OpencodeModelsResponse(
                success = true,
                availableModels = listOf(OpencodeModelSummary(modelId = "b-model", name = null)),
                currentModelId = "b-model",
            ),
        )
        vm.retryOpencodeModels()
        advanceUntilIdle()
        assertEquals("auto", vm.uiState.value.form.model)

        // b-model has no variants → any non-default effort is invalid → reset;
        // the effort field hides for a variant-less dynamic model.
        vm.setModel("b-model")
        vm.setModelReasoningEffort("high")
        vm.retryOpencodeModels()
        advanceUntilIdle()
        assertEquals("default", vm.uiState.value.form.modelReasoningEffort)
        assertNull(vm.uiState.value.reasoningEffortOptions)

        // A model with variants renders the dynamic effort list.
        vm.setModel("a-model")
        runCurrent()
        assertEquals(
            listOf("default", "a-low"),
            vm.uiState.value.reasoningEffortOptions?.map { it.value },
        )
    }

    @Test
    fun `cursor dual picker defers a base pick while loading, flushes it and guards create`() = runTest {
        val gateway = FakeGateway()
        var parked: Continuation<CursorModelsResponse>? = null
        gateway.cursorHandler = { _ -> suspendCoroutine { parked = it } }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("cursor")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.cursor is CursorUi.Loading)

        // Base picked while the catalog is still loading → deferred.
        vm.setCursorBase("composer-2.5")
        runCurrent()
        assertEquals("composer-2.5", vm.uiState.value.form.cursorSelectedBase)

        parked!!.resumeWith(
            Result.success(
                CursorModelsResponse(
                    success = true,
                    availableModels = listOf(
                        OpencodeModelSummary(modelId = "composer-2.5[fast=true]", name = null),
                        OpencodeModelSummary(modelId = "composer-2.5[smart=true]", name = null),
                    ),
                    cliModelSkus = emptyList(),
                ),
            ),
        )
        advanceUntilIdle()
        // Flush applied the deferred base: multi-variant → wire stays Auto.
        val ready = vm.uiState.value.cursor
        assertTrue(ready is CursorUi.Ready)
        assertEquals(CursorModels.PickerMode.DUAL, ready.mode)
        assertEquals(listOf("auto", "composer-2.5"), ready.modelOptions.map { it.value })
        assertEquals("composer-2.5", ready.selectedModel)
        assertTrue(ready.showVariantPicker)
        assertEquals("auto", ready.selectedVariant) // placeholder while no wire picked

        // Create without a variant pick is blocked with the guard message.
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)
        vm.create()
        advanceUntilIdle()
        assertEquals(0, gateway.spawnCalls.size)
        assertEquals("Select variant", vm.uiState.value.spawnError)

        // Variant pick sends the exact wire id.
        vm.setCursorVariant("composer-2.5[smart=true]")
        vm.create()
        advanceUntilIdle()
        assertEquals(1, gateway.spawnCalls.size)
        assertEquals("composer-2.5[smart=true]", gateway.spawnCalls.single().second.model)
    }

    @Test
    fun `cursor flat picker sends the wire and reconciles unlisted selections`() = runTest {
        val gateway = FakeGateway()
        val machines = FakeMachineStore(listOf(machine("m1"), machine("m2")))
        val vm = buildViewModel(gateway, machines, FakePrefs())
        advanceUntilIdle()
        gateway.cursorResults = mutableListOf(
            CursorModelsResponse(
                success = true,
                availableModels = listOf(OpencodeModelSummary(modelId = "alpha-2", name = null)),
                cliModelSkus = emptyList(),
            ),
        )
        vm.setAgent("cursor")
        advanceUntilIdle()
        val ready = vm.uiState.value.cursor
        assertTrue(ready is CursorUi.Ready)
        assertEquals(CursorModels.PickerMode.FLAT, ready.mode)
        assertEquals(listOf("auto", "alpha-2"), ready.modelOptions.map { it.value })
        assertFalse(ready.showVariantPicker)

        // Flat pick routes through setModel; the base row tracks the wire.
        vm.setModel("alpha-2")
        runCurrent()
        assertEquals("alpha-2", vm.uiState.value.form.model)
        assertEquals("alpha-2", vm.uiState.value.form.cursorSelectedBase)

        // A machine switch refetches (per-machine key); a catalog that no
        // longer lists the wire resets model + base to Auto.
        gateway.cursorResults = mutableListOf(
            CursorModelsResponse(
                success = true,
                availableModels = listOf(OpencodeModelSummary(modelId = "beta-1", name = null)),
                cliModelSkus = emptyList(),
            ),
        )
        vm.setMachine("m2")
        advanceUntilIdle()
        assertEquals(listOf("m1", "m2"), gateway.cursorCalls)
        assertEquals("auto", vm.uiState.value.form.model)
        assertEquals("auto", vm.uiState.value.form.cursorSelectedBase)
    }

    @Test
    fun `copilot and kimi reconcile unlisted selections and label their rows`() = runTest {
        val gateway = FakeGateway().apply {
            copilotResults = mutableListOf(
                CopilotModelsResponse(
                    success = true,
                    availableModels = listOf(CopilotModelSummary(modelId = "gpt-5.2", name = "GPT-5.2")),
                ),
            )
            kimiResults = mutableListOf(
                KimiModelsResponse(
                    success = true,
                    availableModels = listOf(KimiModelSummary(modelId = "glm-5.3", name = "GLM-5.3", provider = "TheHive")),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("copilot")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertEquals(listOf("m1" to "/repo"), gateway.copilotCalls)
        assertEquals(
            listOf(OptionItem("auto", "Auto"), OptionItem("gpt-5.2", "GPT-5.2")),
            vm.uiState.value.modelOptions,
        )
        vm.setModel("gpt-5.2")
        gateway.copilotResults = mutableListOf(CopilotModelsResponse(success = true, availableModels = emptyList()))
        vm.setDirectory("/repo2") // new cwd key → refetch → reconcile
        advanceUntilIdle()
        assertEquals("auto", vm.uiState.value.form.model)

        vm.setAgent("kimi")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertEquals(listOf("m1" to "/repo"), gateway.kimiCalls)
        assertEquals(
            listOf(OptionItem("auto", "Default"), OptionItem("glm-5.3", "TheHive — GLM-5.3")),
            vm.uiState.value.modelOptions,
        )
    }

    @Test
    fun `dsh machine catalog drives the picker and drops stale preference tuples`() = runTest {
        val gateway = FakeGateway().apply {
            dshResults = mutableListOf(
                DshModelsResponse(
                    success = true,
                    availableModels = listOf(
                        DshModelSummary(modelId = "[\"newapi\",\"glm-5.3\"]", name = "GLM-5.3"),
                        // No display name — the raw tuple is the label.
                        DshModelSummary(modelId = "[\"newapi\",\"deepseek-v3.2\"]"),
                    ),
                ),
            )
        }
        // A remembered launch default the catalog no longer advertises.
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf(
                    "m1" to mapOf(
                        "dsh" to PreferredLaunchSettings(model = "[\"newapi\",\"gone-model\"]"),
                    ),
                ),
            ),
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()

        vm.setAgent("dsh")
        advanceUntilIdle()
        // Machine-scoped probe with no cwd gate (web `useDshModelsForMachine`).
        assertEquals(listOf("m1"), gateway.dshCalls)
        assertEquals(
            listOf(
                OptionItem("auto", "Default"),
                OptionItem("[\"newapi\",\"glm-5.3\"]", "GLM-5.3"),
                OptionItem("[\"newapi\",\"deepseek-v3.2\"]", "[\"newapi\",\"deepseek-v3.2\"]"),
            ),
            vm.uiState.value.modelOptions,
        )
        // A stale tuple would be rejected by the ACP server — back to Default.
        assertEquals("auto", vm.uiState.value.form.model)

        // A pick is kept verbatim; the form carries the opaque value to spawn.
        vm.setModel("[\"newapi\",\"glm-5.3\"]")
        runCurrent()
        assertEquals("[\"newapi\",\"glm-5.3\"]", vm.uiState.value.form.model)
        val request = NewSessionLogic.buildSpawnRequest(vm.uiState.value.form, codexFastTierVisible = false)
        assertEquals("[\"newapi\",\"glm-5.3\"]", request.model)
    }

    @Test
    fun `dsh rows from the hub's catalog sit under their gateway and an unreachable one cannot be picked`() = runTest {
        val gateway = FakeGateway().apply {
            dshResults = mutableListOf(
                DshModelsResponse(
                    success = true,
                    catalogRevision = 7,
                    availableModels = listOf(
                        DshModelSummary(
                            modelId = """["hapi-11111111","made-up-model"]""", name = "Made-up",
                            sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
                        ),
                        // Same name, another gateway: the gateway's name is what tells the two rows apart.
                        DshModelSummary(
                            modelId = """["hapi-22222222","made-up-model"]""", name = "Made-up",
                            sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false,
                            unavailableReason = "machine-offline",
                        ),
                    ),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("dsh")
        advanceUntilIdle()
        val options = vm.uiState.value.modelOptions.orEmpty()
        assertEquals(listOf("auto", """["hapi-11111111","made-up-model"]""", """["hapi-22222222","made-up-model"]"""), options.map { it.value })
        assertEquals(listOf(null, "gw-home", "gw-away"), options.map { it.group })
        assertEquals(listOf(true, true, false), options.map { it.enabled })
        assertEquals(listOf(null, null, "machine-offline"), options.map { it.unavailableReason })
        // No error is shown: the list arrived; one of its rows just cannot be used.
        assertNull(vm.uiState.value.modelsError)

        // A row the machine cannot use is not a pick; the gateway's reason stays on the row.
        assertEquals("machine-offline", options[2].unavailableReason)
        assertFalse(options[2].enabled)
    }

    @Test
    fun `claude rows from the hub's catalog replace the aliases, sit under their gateway and keep an unreachable one from being picked`() = runTest {
        val gateway = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(
                    success = true,
                    catalogRevision = 3,
                    availableModels = listOf(
                        ClaudeModelSummary(value = "default", displayName = "Made-up Default"),
                        ClaudeModelSummary(
                            value = "src_aaaaaaaa:made-up-big", displayName = "Made-up Big",
                            sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
                        ),
                        ClaudeModelSummary(
                            value = "src_bbbbbbbb:made-up-small", displayName = "Made-up Small",
                            sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false,
                            unavailableReason = "machine-offline",
                        ),
                    ),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        // Claude is the form's first agent: the machine was asked for its list once (web `useClaudeModels`).
        assertEquals(listOf("m1"), gateway.claudeCalls)
        val options = vm.uiState.value.modelOptions.orEmpty()
        assertEquals(listOf("auto", "src_aaaaaaaa:made-up-big", "src_bbbbbbbb:made-up-small"), options.map { it.value })
        assertEquals(listOf("Default", "Made-up Big", "Made-up Small"), options.map { it.label })
        assertEquals(listOf(null, "gw-home", "gw-away"), options.map { it.group })
        assertEquals(listOf(true, true, false), options.map { it.enabled })
        assertEquals(listOf(null, null, "machine-offline"), options.map { it.unavailableReason })
        assertTrue(options.none { it.value in ClaudeModels.PRESETS }, "the aliases are listed")
        assertNull(vm.uiState.value.modelsError)
        assertFalse(vm.uiState.value.modelsLoading)

        // A pick is the catalog's value, carried to the spawn as it is.
        vm.setModel("src_aaaaaaaa:made-up-big")
        runCurrent()
        val request = NewSessionLogic.buildSpawnRequest(vm.uiState.value.form, codexFastTierVisible = false)
        assertEquals("src_aaaaaaaa:made-up-big", request.model)
    }

    @Test
    fun `claude keeps its built-in list while the hub has no catalog and when the list cannot be read`() = runTest {
        // A hub without the catalog answers the runner's own list, with no revision: not the catalog's rows.
        val plain = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(success = true, availableModels = listOf(ClaudeModelSummary(value = "sonnet", displayName = "Sonnet"))),
            )
        }
        val plainVm = buildViewModel(plain, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals(NewSessionCatalogs.CLAUDE_MODELS, plainVm.uiState.value.modelOptions)

        // The request fails: nothing is said, nothing spins, the five rows stand.
        val failed = FakeGateway().apply { claudeThrows = ApiError(500, body = "boom") }
        val failedVm = buildViewModel(failed, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals(NewSessionCatalogs.CLAUDE_MODELS, failedVm.uiState.value.modelOptions)
        assertNull(failedVm.uiState.value.modelsError)
        assertFalse(failedVm.uiState.value.modelsLoading)
    }

    @Test
    fun `a claude selection the list no longer has stays, and says so`() = runTest {
        val gone = "src_cccccccc:made-up-gone"
        val gateway = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(
                    success = true,
                    catalogRevision = 3,
                    availableModels = listOf(
                        ClaudeModelSummary(value = "default"),
                        ClaudeModelSummary(
                            value = "src_aaaaaaaa:made-up-big", displayName = "Made-up Big",
                            sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true,
                        ),
                    ),
                ),
            )
        }
        // A remembered launch default the catalog no longer offers.
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf("m1" to mapOf("claude" to PreferredLaunchSettings(model = gone))),
            ),
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()

        assertEquals(gone, vm.uiState.value.form.model)
        val options = vm.uiState.value.modelOptions.orEmpty()
        assertEquals(listOf("auto", gone, "src_aaaaaaaa:made-up-big"), options.map { it.value })
        assertEquals("made-up-gone (no longer listed)", options[1].label)
        assertTrue(options[1].enabled)
        assertEquals(gone, NewSessionLogic.buildSpawnRequest(vm.uiState.value.form, codexFastTierVisible = false).model)
    }

    @Test
    fun `a create the hub refused because the model cannot be used says why in the page's words and reads the list again`() = runTest {
        val big = ClaudeModelSummary(
            value = "src_bbbbbbbb:made-up-big", displayName = "Made-up Big",
            sourceId = "src_bbbbbbbb", sourceName = "gw-away",
        )
        val gateway = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(success = true, catalogRevision = 3, availableModels = listOf(ClaudeModelSummary(value = "default"), big)),
                // After the refusal the gateway's machine is gone: the same row, greyed out with the hub's reason.
                ClaudeModelsResponse(
                    success = true, catalogRevision = 4,
                    availableModels = listOf(
                        ClaudeModelSummary(value = "default"),
                        big.copy(available = false, unavailableReason = "machine-offline"),
                    ),
                ),
            )
            spawnThrows = ApiError(
                status = 409,
                code = "model_unavailable",
                body = """{"error":"This model cannot be used on this machine (machine-offline)","code":"model_unavailable","reasonCode":"machine-offline"}""",
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals(1, gateway.claudeCalls.size)
        vm.setModel(big.value)
        vm.setDirectory("/repo")
        advanceUntilIdle()

        vm.create()
        advanceUntilIdle()

        // The form stays; what is said is the page's sentence for the hub's code, not the hub's own.
        assertEquals(1, gateway.spawnCalls.size)
        assertEquals("That machine is offline", vm.uiState.value.spawnError)
        assertFalse(vm.uiState.value.isSpawning)
        // The list was read again (the once-per-machine skip does not apply), and the row now says why.
        assertEquals(2, gateway.claudeCalls.size)
        val row = vm.uiState.value.modelOptions.orEmpty().first { it.value == big.value }
        assertFalse(row.enabled)
        assertEquals("machine-offline", row.unavailableReason)
        // The pick is not moved to another model behind the user's back.
        assertEquals(big.value, vm.uiState.value.form.model)
    }

    @Test
    fun `any other refusal of a create is said as before and does not read the list again`() = runTest {
        val gateway = FakeGateway().apply {
            spawnThrows = ApiError(status = 409, code = "agent_unavailable", body = """{"error":"Not installed","code":"agent_unavailable"}""")
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/repo")
        advanceUntilIdle()
        val callsBefore = gateway.claudeCalls.size

        vm.create()
        advanceUntilIdle()

        assertEquals(NewSessionStrings().selectedAgentUnavailable, vm.uiState.value.spawnError)
        assertEquals(callsBefore, gateway.claudeCalls.size)
    }

    @Test
    fun `the create form's English sentence for each reason code is the English string table's`() {
        val english = NewSessionStrings()
        val table = generateSequence(java.io.File(System.getProperty("user.dir") ?: ".")) { it.parentFile }
            .first { java.io.File(it, "src/main/res/values/strings.xml").isFile }
            .resolve("src/main/res/values/strings.xml").readText()
        fun sentence(key: String) = Regex("""<string name="$key">(.*?)</string>""").find(table)!!.groupValues[1].replace("\\'", "'")
        for ((code, key) in listOf(
            "http-401" to "model_catalog_reason_bad_key",
            "http-403" to "model_catalog_reason_bad_key",
            "network" to "model_catalog_reason_unreachable",
            "machine-offline" to "model_catalog_reason_machine_offline",
            "machine-old-runner" to "model_catalog_reason_machine_old_runner",
            "session-started-before-catalog" to "model_catalog_reason_started_before_catalog",
            "session-started-locally" to "model_catalog_reason_started_locally",
            "model-missing" to "model_catalog_reason_model_missing",
            "catalog-unavailable" to "model_catalog_reason_catalog_unavailable",
            "not-mounted" to "model_catalog_reason_unavailable",
        )) {
            assertEquals(sentence(key), english.modelUnavailableReason(code), code)
        }
    }

    @Test
    fun `pi resolves provider-qualified picks and drops unsupported effort or unlisted models`() = runTest {
        val gateway = FakeGateway().apply {
            piResults = mutableListOf(
                PiModelsResponse(
                    success = true,
                    availableModels = listOf(
                        PiModelSummary(
                            provider = "anthropic",
                            modelId = "claude",
                            name = "Claude",
                            reasoning = true,
                            thinkingLevelMap = mapOf("low" to "low", "high" to null),
                        ),
                        PiModelSummary(provider = "local", modelId = "nr-model", name = null, reasoning = false),
                    ),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("pi")
        advanceUntilIdle()
        assertEquals(listOf("m1"), gateway.piCalls)
        assertEquals(
            listOf(OptionItem("auto", "Default"), OptionItem("anthropic/claude", "Claude"), OptionItem("local/nr-model", "nr-model")),
            vm.uiState.value.modelOptions,
        )

        // Unsupported thinking level (high mapped to null) resets with the pick.
        vm.setEffort("high")
        vm.setModel("anthropic/claude")
        runCurrent()
        assertEquals("auto", vm.uiState.value.form.effort)
        // The supported dynamic options come from the model's map: the
        // null-mapped high drops, xhigh/max lack explicit entries.
        assertEquals(listOf("auto", "off", "minimal", "low", "medium"), vm.uiState.value.effortOptions?.map { it.value })

        // A non-reasoning model hides the effort field entirely.
        vm.setModel("local/nr-model")
        runCurrent()
        assertNull(vm.uiState.value.effortOptions)
        assertEquals("auto", vm.uiState.value.form.effort)

        // Unlisted pick → model + effort reset.
        vm.setModel("openai/gpt")
        advanceUntilIdle()
        assertEquals("auto", vm.uiState.value.form.model)
    }

    @Test
    fun `flavor catalog loading gates Create until the selection resolves`() = runTest {
        val gateway = FakeGateway()
        var parked: Continuation<GrokModelsResponse>? = null
        gateway.grokHandler = { _, _ -> suspendCoroutine { parked = it } }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("grok")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        vm.setModel("grok-4") // non-default pick while the catalog is pending
        runCurrent()
        assertFalse(vm.uiState.value.canCreate)
        assertTrue(vm.uiState.value.modelsLoading)

        // Auto picked while the catalog is pending: the arrival of a catalog
        // that proves Auto unsupported coerces the permission mode.
        vm.setPermissionMode("auto")
        runCurrent()
        assertEquals("auto", vm.uiState.value.form.permissionMode)

        parked!!.resumeWith(
            Result.success(
                GrokModelsResponse(
                    success = true,
                    availableModels = listOf(GrokModelSummary(modelId = "grok-4", name = null)),
                    autoPermissionModeSupported = false,
                ),
            ),
        )
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)
        assertEquals("grok-4", vm.uiState.value.form.model)
        assertEquals("default", vm.uiState.value.form.permissionMode)
    }

    // ------------------------------------------------- codex import (A) --

    private fun codexSession(
        id: String,
        title: String = "Session $id",
        cwd: String? = "/repo",
    ): CodexLocalSessionSummary = CodexLocalSessionSummary(
        id = id,
        title = title,
        cwd = cwd,
        file = "/rollout/$id.json",
        modifiedAt = 1_700_000_000_000,
    )

    @Test
    fun `codex import at create replaces spawn, resumes and emits the resumed id`() = runTest {
        val gateway = FakeGateway().apply {
            codexSessionsResult = CodexLocalSessionsResponse(
                success = true,
                sessions = listOf(codexSession("thread-1")),
            )
            syncResult = CodexDesktopScriptResponse(
                success = true,
                syncedCount = 1,
                sessionIds = listOf("thread-1"),
                hapiSessionIds = listOf("h-1"),
            )
        }
        val prefs = FakePrefs()
        val vmScope = newVmScope()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs, scope = vmScope)
        advanceUntilIdle()

        val spawnedIds = mutableListOf<String>()
        vmScope.launch { vm.spawned.collect(spawnedIds::add) }

        vm.setAgent("codex")
        vm.setDirectory("/data/github/hapi")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)

        vm.openCodexImportDialog()
        advanceUntilIdle()
        assertEquals(listOf<Pair<String?, String?>>("/data/github/hapi" to "m1"), gateway.codexSessionsCalls)

        vm.codexImport.toggleSession("thread-1")
        vm.codexImport.confirm() // exactly one checked row → inline select + close
        advanceUntilIdle()
        assertFalse(vm.codexImport.state.value.open)
        assertEquals("thread-1", vm.codexImport.state.value.selectedSessionId)
        // Selecting inline adopts the session cwd as the form directory.
        assertEquals("/repo", vm.uiState.value.form.directory)
        assertTrue(vm.uiState.value.canCreate)

        vm.create()
        advanceUntilIdle()

        assertEquals(0, gateway.spawnCalls.size, "import replaces the spawn call")
        val sync = gateway.syncCalls.single()
        assertEquals(listOf("thread-1"), sync.sessionIds)
        assertEquals("/repo", sync.cwd, "session cwd wins over the form directory")
        assertEquals("m1", sync.machineId, "listing machine id backfilled from the load")
        assertNull(sync.model, "model=auto is omitted")
        assertNull(sync.modelReasoningEffort, "default effort is omitted")
        assertNull(sync.serviceTier, "fast tier not visible")
        assertEquals("default", sync.collaborationMode, "collaborationMode always sent")
        assertEquals(false, sync.yolo)
        assertEquals(listOf<Pair<String, String?>>("h-1" to null), gateway.resumeCalls, "default permission mode omits resume permissionMode")
        assertEquals(listOf("s-resumed"), spawnedIds)
        assertEquals(setOf("thread-1"), vm.codexImport.state.value.importedMarkers.keys)
        assertEquals("m1", prefs.stored.lastMachineId)
        assertTrue(prefs.draftCleared)
    }

    @Test
    fun `codex import soft failure lands raw in the create error`() = runTest {
        val gateway = FakeGateway().apply {
            codexSessionsResult = CodexLocalSessionsResponse(
                success = true,
                sessions = listOf(codexSession("thread-1", cwd = null)),
            )
            syncResult = CodexDesktopScriptResponse(success = false, error = "boom")
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("codex")
        vm.setDirectory("/data/work")
        advanceUntilIdle()

        vm.openCodexImportDialog()
        advanceUntilIdle()
        vm.codexImport.toggleSession("thread-1")
        vm.codexImport.confirm()
        advanceUntilIdle()
        assertEquals("thread-1", vm.codexImport.state.value.selectedSessionId)

        vm.create()
        advanceUntilIdle()

        assertEquals(1, gateway.syncCalls.size)
        assertEquals(0, gateway.resumeCalls.size)
        assertEquals("boom", vm.uiState.value.spawnError, "soft failure error is raw, not normalized")
    }

    @Test
    fun `codex load failure surfaces on the inline section and clears context`() = runTest {
        val gateway = FakeGateway().apply {
            codexSessionsThrows = RuntimeException("rpc down")
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("codex")
        vm.setDirectory("/data/work")
        vm.openCodexImportDialog()
        advanceUntilIdle()

        val state = vm.codexImport.state.value
        assertTrue(state.open)
        assertTrue(state.sessions.isEmpty())
        assertNull(state.machineId)
        assertEquals("rpc down", state.error)
        assertEquals("rpc down", vm.uiState.value.codexImport.error)
    }

    @Test
    fun `switching away from codex clears import state`() = runTest {
        val gateway = FakeGateway().apply {
            codexSessionsResult = CodexLocalSessionsResponse(
                success = true,
                sessions = listOf(codexSession("thread-1")),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("codex")
        vm.setDirectory("/data/work")
        vm.openCodexImportDialog()
        advanceUntilIdle()
        vm.codexImport.toggleSession("thread-1")
        vm.codexImport.confirm()
        advanceUntilIdle()
        assertEquals("thread-1", vm.codexImport.state.value.selectedSessionId)

        vm.setAgent("claude")
        advanceUntilIdle()

        val state = vm.codexImport.state.value
        assertFalse(state.open)
        assertTrue(state.sessions.isEmpty())
        assertNull(state.selectedSessionId)
        assertNull(state.error)
        assertNull(state.machineId)
    }

    @Test
    fun `machine change drops the codex listing context`() = runTest {
        val gateway = FakeGateway().apply {
            codexSessionsResult = CodexLocalSessionsResponse(
                success = true,
                sessions = listOf(codexSession("thread-1")),
                machineId = "m1",
            )
        }
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", workspaceRoots = listOf("/data")), machine("m2"))),
            FakePrefs(),
        )
        advanceUntilIdle()

        vm.setAgent("codex")
        vm.setDirectory("/data/work")
        vm.openCodexImportDialog()
        advanceUntilIdle()
        assertEquals("m1", vm.codexImport.state.value.machineId)

        vm.setMachine("m2")
        advanceUntilIdle()

        val state = vm.codexImport.state.value
        assertTrue(state.sessions.isEmpty())
        assertNull(state.machineId)
        assertNull(state.selectedSessionId)
    }

    // ------------------------------------------------- duplicate merge (B) --

    @Test
    fun `bulk import with duplicates emits the merge redirect via spawned`() = runTest {
        val gateway = FakeGateway().apply {
            codexSessionsResult = CodexLocalSessionsResponse(
                success = true,
                sessions = listOf(codexSession("thread-1"), codexSession("thread-2")),
                machineId = "m1",
            )
            syncResult = CodexDesktopScriptResponse(
                success = true,
                syncedCount = 2,
                sessionIds = listOf("thread-1", "thread-2"),
                hapiSessionIds = listOf("h-1", "h-2"),
            )
            duplicateResult = CodexDuplicateSessionsResponse(
                success = true,
                duplicates = listOf(
                    CodexDuplicateSessionGroup(
                        codexSessionId = "thread-1",
                        hapiSessionIds = listOf("h-1", "h-2"),
                        canonicalSessionId = "h-1",
                    ),
                ),
            )
            mergeResult = CodexMergeDuplicateSessionsResponse(
                success = true,
                merged = listOf(
                    CodexDuplicateSessionGroup(
                        codexSessionId = "thread-1",
                        hapiSessionIds = listOf("h-1", "h-2"),
                        canonicalSessionId = "h-9",
                    ),
                ),
                mergedCount = 1,
            )
        }
        val vmScope = newVmScope()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), scope = vmScope)
        advanceUntilIdle()

        val spawnedIds = mutableListOf<String>()
        vmScope.launch { vm.spawned.collect(spawnedIds::add) }

        vm.setAgent("codex")
        vm.setDirectory("/repo")
        vm.openCodexImportDialog()
        advanceUntilIdle()

        vm.codexImport.toggleSession("thread-1")
        vm.codexImport.toggleSession("thread-2")
        vm.codexImport.confirm()
        advanceUntilIdle()

        // Import closed the dialog; detection armed the confirm.
        val state = vm.codexImport.state.value
        assertFalse(state.open)
        assertTrue(state.duplicateMergeConfirmOpen)
        assertNull(state.duplicateDetectError)
        assertNull(vm.uiState.value.codexImport.duplicateDetectError)

        vm.mergeDuplicateCodexSessions()
        advanceUntilIdle()

        assertEquals(listOf("h-9"), spawnedIds, "merge redirect rides the spawned one-shot")
        assertFalse(vm.codexImport.state.value.duplicateMergeConfirmOpen)
    }

    // ----------------------------- history import: Claude, Cursor, OpenCode, DSH --

    private fun localSession(id: String, cwd: String? = "/repo/$id"): LocalSessionItem = LocalSessionItem(
        id = id,
        title = "Session $id",
        lastUserMessage = "message $id",
        cwd = cwd,
        file = "/store/$id",
        modifiedAt = 1_700_000_000_000,
        messageCount = 2,
    )

    /** A gateway whose flavor list answers with [sessions] and whose import makes a Hapi session for each. */
    private fun historyGateway(vararg sessions: LocalSessionItem) = FakeGateway().apply {
        localSessionsResult = LocalSessionsResponse(success = true, sessions = sessions.toList(), machineId = "m1")
        localImportResult = LocalImportResponse(
            success = true,
            machineId = "m1",
            results = sessions.map { LocalImportResult(sessionId = it.id, hapiSessionId = "hapi-${it.id}", action = "created") },
        )
        piReopenResult = ReopenSessionResponse(sessionId = "hapi-reopened", resumed = true)
    }

    /**
     * Opens the flavor's dialog, waits for the list (no row is toggled while it loads, as on the web), checks [id]
     * and confirms: the one row is chosen on the strip, and the dialog closes.
     */
    private fun TestScope.chooseHistory(vm: NewSessionViewModel, id: String) {
        vm.openLocalImportDialog()
        advanceUntilIdle()
        val controller = vm.localImports.getValue(LocalImportFlavor.of(vm.uiState.value.form.agent)!!)
        controller.toggle(id)
        controller.confirm()
        advanceUntilIdle()
    }

    @Test
    fun `the strip is on the page for the four flavors, and opens the list dialog`() = runTest {
        val gateway = historyGateway(localSession("a", cwd = "/data/work"), localSession("b", cwd = "/data/work"))
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        for ((agent, flavor) in listOf("claude" to LocalImportFlavor.Claude, "cursor" to LocalImportFlavor.Cursor, "opencode" to LocalImportFlavor.Opencode, "dsh" to LocalImportFlavor.Dsh)) {
            vm.setAgent(agent)
            vm.setDirectory("/data/work")
            advanceUntilIdle()
            val section = vm.uiState.value.localImport
            assertNull(section.selectedTitle, "$agent: nothing chosen, the strip says its description")
            assertNull(section.dialog)
            assertEquals(LocalImportStrings::class.java, section.words!!::class.java)

            vm.openLocalImportDialog()
            advanceUntilIdle()
            assertNotNull(vm.uiState.value.localImport.dialog, "$agent: the dialog is open")
            assertEquals(Triple<LocalImportFlavor, String?, String?>(flavor, "/data/work", "m1"), gateway.localListCalls.last())
            assertEquals("/data/work", vm.uiState.value.localImport.dialog!!.directory, "the filter is the form's directory: it has sessions")
            vm.localImports.getValue(flavor).close()
        }
        assertEquals(4, gateway.localListCalls.size)
    }

    @Test
    fun `choosing a history puts its title on the strip and its directory in the form`() = runTest {
        val gateway = historyGateway(localSession("a", cwd = "/elsewhere/a"))
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/data/work")
        chooseHistory(vm, "a")
        advanceUntilIdle()
        assertEquals("Session a", vm.uiState.value.localImport.selectedTitle)
        assertEquals("/elsewhere/a", vm.uiState.value.form.directory)
        assertNull(vm.uiState.value.localImport.dialog, "the dialog closed")
        assertFalse(vm.uiState.value.formLocked)
        assertTrue(vm.uiState.value.canCreate)

        vm.clearLocalImportSelection()
        advanceUntilIdle()
        assertNull(vm.uiState.value.localImport.selectedTitle)
    }

    @Test
    fun `Create with a Claude history imports it with the form's choices and opens what it made`() = runTest {
        val gateway = historyGateway(localSession("a"))
        val prefs = FakePrefs()
        val vmScope = newVmScope()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs, scope = vmScope)
        advanceUntilIdle()
        val spawnedIds = mutableListOf<String>()
        vmScope.launch { vm.spawned.collect(spawnedIds::add) }

        vm.setDirectory("/data/work")
        vm.setModel("sonnet")
        vm.setEffort("high")
        vm.setPermissionMode("plan")
        chooseHistory(vm, "a")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)

        vm.create()
        advanceUntilIdle()

        assertTrue(gateway.spawnCalls.isEmpty(), "the import replaces the spawn")
        val (flavor, request) = gateway.localImportCalls.single()
        assertEquals(LocalImportFlavor.Claude, flavor)
        val body = request.toJsonObject()
        assertEquals(JsonPrimitive("a"), body["sessionIds"]!!.jsonArray.single())
        assertEquals(JsonPrimitive("/repo/a"), body["cwd"], "the session's own cwd")
        assertEquals(JsonPrimitive("m1"), body["machineId"], "the machine the list came from")
        assertEquals(JsonPrimitive("sonnet"), body["model"])
        assertEquals(JsonPrimitive("high"), body["effort"])
        assertEquals(JsonPrimitive("plan"), body["permissionMode"])
        assertFalse("modelReasoningEffort" in body, "Claude names no reasoning effort")
        assertEquals(listOf("hapi-a"), gateway.piReopenCalls)
        assertEquals(listOf("hapi-reopened"), spawnedIds)
        assertEquals("m1", prefs.stored.lastMachineId)
        assertTrue(prefs.draftCleared)
    }

    @Test
    fun `Create with a Claude history on its defaults clears the launch config with explicit nulls`() = runTest {
        // A hub with the stock permission default (Yolo) and no model of its own.
        val gateway = historyGateway(localSession("a")).apply { hubSpawn = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo") }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/data/work")
        chooseHistory(vm, "a")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()
        val body = gateway.localImportCalls.single().second.toJsonObject()
        assertEquals(JsonNull, body["model"], "`model: resolvedModel ?? null` — present, to clear a stale one")
        assertEquals(JsonNull, body["effort"])
        assertEquals(JsonPrimitive("bypassPermissions"), body["permissionMode"], "the hub's stock default for Claude")
    }

    @Test
    fun `Create with a DSH history sends its model and permission mode, and a reasoning effort only when one was picked`() = runTest {
        val gateway = historyGateway(localSession("d1")).apply { hubSpawn = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo") }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("dsh")
        vm.setDirectory("/data/work")
        chooseHistory(vm, "d1")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()
        val body = gateway.localImportCalls.single().second.toJsonObject()
        assertEquals(LocalImportFlavor.Dsh, gateway.localImportCalls.single().first)
        assertEquals(JsonNull, body["model"])
        assertEquals(JsonPrimitive("yolo"), body["permissionMode"], "the hub's stock default, DSH's own")
        assertFalse("modelReasoningEffort" in body, "an unset level is not named")
        assertEquals(listOf("hapi-reopened"), gateway.piReopenCalls.map { "hapi-reopened" })
    }

    @Test
    fun `Create with an OpenCode history always names its reasoning effort`() = runTest {
        val gateway = historyGateway(localSession("o1")).apply { hubSpawn = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo") }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("opencode")
        vm.setDirectory("/data/work")
        chooseHistory(vm, "o1")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()
        val (flavor, request) = gateway.localImportCalls.single()
        assertEquals(LocalImportFlavor.Opencode, flavor)
        val body = request.toJsonObject()
        assertEquals(JsonNull, body["model"])
        assertEquals(JsonNull, body["modelReasoningEffort"], "`modelReasoningEffort: resolved ?? null` — present")
        assertEquals(JsonPrimitive("yolo"), body["permissionMode"])
    }

    @Test
    fun `Create with a Cursor history sends the session, its cwd and the machine only`() = runTest {
        val gateway = historyGateway(localSession("c1"))
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setAgent("cursor")
        vm.setDirectory("/data/work")
        chooseHistory(vm, "c1")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()
        val (flavor, request) = gateway.localImportCalls.single()
        assertEquals(LocalImportFlavor.Cursor, flavor)
        val body = request.toJsonObject().keys.toList()
        assertEquals(listOf("sessionIds", "cwd", "machineId"), body)
    }

    @Test
    fun `a history that failed to import is said as the form's error, and nothing is spawned`() = runTest {
        val gateway = historyGateway(localSession("a")).apply {
            localImportResult = LocalImportResponse(
                success = false,
                results = listOf(LocalImportResult(sessionId = "a", hapiSessionId = null, error = LocalImportError(code = "already_in_hapi", message = "dup"))),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/data/work")
        chooseHistory(vm, "a")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()
        assertEquals("This Claude session is already imported into HAPI and has no new messages to add.", vm.uiState.value.spawnError)
        assertTrue(gateway.spawnCalls.isEmpty())
        assertTrue(gateway.piReopenCalls.isEmpty())
        assertFalse(vm.uiState.value.localImport.busy)
        assertTrue(vm.uiState.value.canCreate, "the form is unlocked again")
    }

    @Test
    fun `the form is locked and Create waits while the list is read`() = runTest {
        val gateway = historyGateway(localSession("a")).apply { localListWait = CompletableDeferred() }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/data/work")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)
        vm.openLocalImportDialog()
        // The lock is the controller's at once; the page reads it through the combined state, once that has run.
        assertTrue(vm.localImports.getValue(LocalImportFlavor.Claude).state.value.loading, "said at once")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.formLocked)
        assertFalse(vm.uiState.value.canCreate)
        gateway.localListWait!!.complete(Unit)
        advanceUntilIdle()
        assertFalse(vm.uiState.value.formLocked)
    }

    @Test
    fun `a machine change or an agent switch clears the chosen history`() = runTest {
        val gateway = historyGateway(localSession("a"))
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"), machine("m2"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/data/work")
        chooseHistory(vm, "a")
        advanceUntilIdle()
        assertEquals("Session a", vm.uiState.value.localImport.selectedTitle)

        vm.setAgent("codex")
        advanceUntilIdle()
        assertNull(vm.localImports.getValue(LocalImportFlavor.Claude).state.value.selectedSessionId)

        vm.setAgent("claude")
        vm.setDirectory("/data/work")
        chooseHistory(vm, "a")
        advanceUntilIdle()
        assertNotNull(vm.localImports.getValue(LocalImportFlavor.Claude).state.value.selectedSessionId)
        vm.setMachine("m2")
        advanceUntilIdle()
        assertNull(vm.localImports.getValue(LocalImportFlavor.Claude).state.value.selectedSessionId, "the listing machine is gone, and so is what it listed")
        assertNull(vm.localImports.getValue(LocalImportFlavor.Claude).state.value.machineId)
    }

    @Test
    fun `what a bulk import came to is said in the notices`() = runTest {
        val gateway = historyGateway(localSession("a"), localSession("b")).apply {
            localImportResult = LocalImportResponse(
                success = false,
                results = listOf(
                    LocalImportResult(sessionId = "a", hapiSessionId = "hapi-a", action = "created"),
                    LocalImportResult(sessionId = "b", hapiSessionId = null, error = LocalImportError(code = "session_active", message = "busy")),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        val notices = mutableListOf<LocalImportNotice>()
        backgroundScope.launch { vm.importNotices.collect { notices.add(it) } }
        vm.setDirectory("/data/work")
        vm.openLocalImportDialog()
        advanceUntilIdle()
        vm.localImports.getValue(LocalImportFlavor.Claude).selectAll()
        vm.localImports.getValue(LocalImportFlavor.Claude).confirm()
        advanceUntilIdle()
        assertEquals(
            listOf(
                LocalImportNotice("Claude sessions imported", "Imported 1 Claude sessions."),
                LocalImportNotice("Claude import failed", "1 sessions failed: Stop the active Hapi Claude session before importing newer native history."),
            ),
            notices,
        )
    }

    @Test
    fun `the history import request of each flavor`() {
        val session = LocalSessionItem(id = "x", title = "t", cwd = "/repo/x", file = "f", modifiedAt = 1)
        val form = NewSessionForm(machineId = "m1", directory = "/form", agent = "claude", model = "sonnet", effort = "high", modelReasoningEffort = "max", permissionMode = "plan")
        val claude = NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Claude, form, session, formMachineId = "m1", importMachineId = null)
        assertEquals("m1", claude.machineId, "the form's machine when the list named none")
        assertEquals("/repo/x", claude.cwd)
        assertTrue(claude.includeModel); assertEquals("sonnet", claude.model)
        assertTrue(claude.includeEffort); assertEquals("high", claude.effort)
        assertFalse(claude.includeModelReasoningEffort)
        assertTrue(claude.includePermissionMode); assertEquals("plan", claude.permissionMode)

        // A session without a cwd falls back to the form's; a mode outside the flavor's catalog to its default.
        val bare = NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Claude, form.copy(directory = "  /form/  "), session.copy(cwd = null), "m1", importMachineId = "m-echo")
        assertEquals("/form/", bare.cwd)
        assertEquals("m-echo", bare.machineId, "the machine the list came from")
        val outside = NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Claude, form.copy(permissionMode = "safe-yolo"), session, "m1", null)
        assertEquals("default", outside.permissionMode)

        val dsh = NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Dsh, form.copy(agent = "dsh", permissionMode = "yolo"), session, "m1", null)
        assertTrue(dsh.includeModel); assertEquals("sonnet", dsh.model)
        assertFalse(dsh.includeEffort)
        assertTrue(dsh.includeModelReasoningEffort, "DSH: named when one was picked"); assertEquals("max", dsh.modelReasoningEffort)
        assertFalse(NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Dsh, form.copy(modelReasoningEffort = "default"), session, "m1", null).includeModelReasoningEffort)

        val opencode = NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Opencode, form.copy(modelReasoningEffort = "default", permissionMode = "plan"), session, "m1", null)
        assertTrue(opencode.includeModelReasoningEffort, "OpenCode: always named"); assertNull(opencode.modelReasoningEffort)
        assertEquals("plan", opencode.permissionMode)

        val cursor = NewSessionLogic.buildLocalImportRequest(LocalImportFlavor.Cursor, form, session, "m1", null)
        assertFalse(cursor.includeModel); assertFalse(cursor.includeEffort); assertFalse(cursor.includeModelReasoningEffort); assertFalse(cursor.includePermissionMode)
        assertEquals(listOf("sessionIds", "cwd", "machineId"), cursor.toJsonObject().keys.toList())
    }

    // ------------------------------------------------------ pi import (C) --

    private fun piSession(
        id: String,
        title: String = "Session $id",
        cwd: String? = "/repo",
    ): PiLocalSessionSummary = PiLocalSessionSummary(
        id = id,
        title = title,
        cwd = cwd,
        file = "/pi/$id.jsonl",
        modifiedAt = 1_700_000_000_000,
        messageCount = 2,
    )

    @Test
    fun `pi import at create replaces spawn, reopens and emits the reopened id`() = runTest {
        val gateway = FakeGateway().apply {
            piSessionsResult = PiLocalSessionsResponse(
                success = true,
                machineId = "m1",
                sessions = listOf(piSession("pi-native-1")),
            )
            piImportResult = PiImportSessionsResponse(
                success = true,
                machineId = "m1",
                results = listOf(
                    PiImportResult(
                        piSessionId = "pi-native-1",
                        hapiSessionId = "hapi-imported-1",
                        action = "created",
                        appended = 2,
                    ),
                ),
            )
            piReopenResult = ReopenSessionResponse(sessionId = "hapi-imported-1", resumed = true)
        }
        val prefs = FakePrefs()
        val vmScope = newVmScope()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs, scope = vmScope)
        advanceUntilIdle()

        val spawnedIds = mutableListOf<String>()
        vmScope.launch { vm.spawned.collect(spawnedIds::add) }

        vm.setAgent("pi")
        vm.setDirectory("/data/work")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)

        vm.openPiImportDialog()
        advanceUntilIdle()
        assertEquals(listOf<Pair<String?, String?>>("/data/work" to "m1"), gateway.piSessionsCalls)

        vm.piImport.toggleSession("pi-native-1")
        vm.piImport.confirm() // one checked row → inline select + close
        advanceUntilIdle()
        assertEquals("pi-native-1", vm.piImport.state.value.selectedSessionId)
        // Selecting inline adopts the session cwd as the form directory.
        assertEquals("/repo", vm.uiState.value.form.directory)
        // Launch-only model/effort controls hide while a history is selected.
        assertFalse(vm.uiState.value.showPiLaunchConfig)

        vm.create()
        advanceUntilIdle()

        assertEquals(0, gateway.spawnCalls.size, "the import chain replaces the spawn call")
        val request = gateway.piImportCalls.single()
        assertEquals(listOf("pi-native-1"), request.sessionIds)
        assertEquals("/repo", request.cwd, "session cwd wins over the form directory")
        assertEquals("m1", request.machineId, "listing machine id backfilled from the load")
        assertEquals(listOf("hapi-imported-1"), gateway.piReopenCalls)
        assertEquals(listOf("hapi-imported-1"), spawnedIds)
        assertEquals("m1", prefs.stored.lastMachineId)
        assertTrue(prefs.draftCleared)
    }

    @Test
    fun `clearing the pi selection restores the launch config`() = runTest {
        val gateway = FakeGateway().apply {
            piSessionsResult = PiLocalSessionsResponse(
                success = true,
                machineId = "m1",
                sessions = listOf(piSession("pi-native-1")),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("pi")
        vm.setDirectory("/data/work")
        vm.openPiImportDialog()
        advanceUntilIdle()
        vm.piImport.toggleSession("pi-native-1")
        vm.piImport.confirm()
        advanceUntilIdle()
        assertFalse(vm.uiState.value.showPiLaunchConfig)

        vm.clearPiImportSelection()
        advanceUntilIdle()

        assertNull(vm.piImport.state.value.selectedSessionId)
        assertTrue(vm.uiState.value.showPiLaunchConfig, "no history selected → model/effort apply again")
    }

    @Test
    fun `switching away from pi clears import state`() = runTest {
        val gateway = FakeGateway().apply {
            piSessionsResult = PiLocalSessionsResponse(
                success = true,
                machineId = "m1",
                sessions = listOf(piSession("pi-native-1")),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("pi")
        vm.setDirectory("/data/work")
        vm.openPiImportDialog()
        advanceUntilIdle()
        vm.piImport.toggleSession("pi-native-1")
        vm.piImport.confirm()
        advanceUntilIdle()
        assertEquals("pi-native-1", vm.piImport.state.value.selectedSessionId)

        vm.setAgent("claude")
        advanceUntilIdle()

        val state = vm.piImport.state.value
        assertFalse(state.open)
        assertTrue(state.sessions.isEmpty())
        assertNull(state.selectedSessionId)
        assertNull(state.error)
        assertNull(state.machineId)
    }

    @Test
    fun `machine change drops the pi listing context`() = runTest {
        val gateway = FakeGateway().apply {
            piSessionsResult = PiLocalSessionsResponse(
                success = true,
                machineId = "m1",
                sessions = listOf(piSession("pi-native-1")),
            )
        }
        val vm = buildViewModel(
            gateway,
            FakeMachineStore(listOf(machine("m1", workspaceRoots = listOf("/data")), machine("m2"))),
            FakePrefs(),
        )
        advanceUntilIdle()

        vm.setAgent("pi")
        vm.setDirectory("/data/work")
        vm.openPiImportDialog()
        advanceUntilIdle()
        assertEquals("m1", vm.piImport.state.value.machineId)

        vm.setMachine("m2")
        advanceUntilIdle()

        val state = vm.piImport.state.value
        assertTrue(state.sessions.isEmpty())
        assertNull(state.machineId)
        assertNull(state.selectedSessionId)
    }

    @Test
    fun `pi scan failure surfaces on the inline section`() = runTest {
        val gateway = FakeGateway().apply {
            piSessionsThrows = RuntimeException("rpc down")
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        vm.setAgent("pi")
        vm.setDirectory("/data/work")
        vm.openPiImportDialog()
        advanceUntilIdle()

        assertEquals("rpc down", vm.piImport.state.value.error)
        assertEquals("rpc down", vm.uiState.value.piImport.error)
    }

    // ------------------------------------------------ the page's own facts (batch 42)

    /** Web `agentOptions`: a flavor the hub did not speak of is "not installed"; one it refused for its configuration says so. */
    @Test
    fun `the agents the machine lacks are listed with why`() = runTest {
        val gateway = FakeGateway().apply {
            availabilityResult = AgentAvailabilityResponse(
                listOf(
                    AgentAvailabilityEntry(agent = "claude", available = true),
                    AgentAvailabilityEntry(agent = "codex", available = false, reason = "invalid_configuration"),
                ),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        val state = vm.uiState.value
        assertEquals(listOf("claude"), state.agents.map { it.value })
        val others = state.unavailableAgents
        assertEquals(
            AgentFlavor.CREATABLE.map { it.id }.filter { it != "claude" },
            others.map { it.value },
            "every other creatable flavor, in the catalog's order",
        )
        assertTrue(others.single { it.value == "codex" }.invalidConfiguration)
        assertFalse(others.single { it.value == "cursor" }.invalidConfiguration, "not spoken of: not found")
        assertEquals("Antigravity", others.first().label)
        assertFalse(state.noAgentsAvailable)
        assertNull(state.agentAvailabilityError)
    }

    /**
     * ★ The installed agents are listed in the catalog's order, whatever order the machine answered in (web
     * `CREATABLE_AGENT_FLAVORS.map(…)`, then the available ones). 2026-12-04, on the emulator, with Antigravity,
     * Berry and Pi made installed: they came after Cursor in the app, and come first on the web.
     */
    @Test
    fun `the installed agents are listed in the catalog's order`() = runTest {
        val gateway = FakeGateway().apply {
            availabilityResult = AgentAvailabilityResponse(
                listOf("claude", "codex", "cursor", "agy", "berry", "pi").map { AgentAvailabilityEntry(agent = it, available = true) },
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        assertEquals(listOf("agy", "berry", "claude", "codex", "cursor", "pi"), vm.uiState.value.agents.map { it.value })
    }

    /** Web: a machine with no supported agent is the page's own red line, not a failed check — and nothing is spawned for it. */
    @Test
    fun `a machine with no supported agent is its own line`() = runTest {
        val gateway = FakeGateway().apply {
            availabilityResult = AgentAvailabilityResponse(
                listOf(AgentAvailabilityEntry(agent = "claude", available = false, reason = "not_found")),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        val state = vm.uiState.value
        assertTrue(state.noAgentsAvailable)
        assertNull(state.agentAvailabilityError)
        assertEquals(AgentFlavor.CREATABLE.size, state.unavailableAgents.size)
        assertFalse(state.canCreate)
        vm.setDirectory("/repo")
        advanceUntilIdle()
        vm.create()
        advanceUntilIdle()
        assertEquals(NewSessionStrings().selectedAgentUnavailable, vm.uiState.value.spawnError)
        assertTrue(gateway.spawnCalls.isEmpty())
    }

    /** ★ Before a machine is chosen nothing is asked (web `useAgentAvailability` is off without one): the page says nothing of a check. */
    @Test
    fun `nothing is checked before a machine is chosen`() = runTest {
        val gateway = FakeGateway().apply { availabilityThrows = ApiError(status = 500, code = "boom", body = null) }
        val vm = buildViewModel(gateway, FakeMachineStore(emptyList()), FakePrefs())
        advanceUntilIdle()

        assertTrue(gateway.availabilityCalls.isEmpty())
        assertFalse(vm.uiState.value.agentAvailabilityLoading, "the first signed build said the agents were being checked, for good")
        assertNull(vm.uiState.value.agentAvailabilityError)
        assertTrue(vm.uiState.value.unavailableAgents.isEmpty())
        assertFalse(vm.uiState.value.noAgentsAvailable)
    }

    /** The hub's stock defaults: Claude, the permission mode yolo (Claude's bypassPermissions), Claude's model sonnet. */
    private fun stockHub() = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "sonnet"))

    /**
     * ★ The owner's decision of 2026-12-04 (#19): the form opens on the hub's spawn defaults as the web's does
     * (Settings → General). The stock ones put Claude on Yolo and Sonnet; the app opened on Default and on the
     * CLI's own model until then.
     */
    @Test
    fun `the form opens on the hub's spawn defaults`() = runTest {
        val gateway = FakeGateway().apply { hubSpawn = stockHub() }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        val form = vm.uiState.value.form
        assertEquals("claude", form.agent)
        assertEquals("bypassPermissions", form.permissionMode, "the hub's yolo, for Claude")
        assertEquals("sonnet", form.model, "the hub's model for Claude")
        assertTrue(form.yolo, "the YOLO toggle (Berry's) follows the hub's mode")
        assertFalse(vm.uiState.value.hubDefaultsPending)

        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.canCreate)
        vm.create()
        advanceUntilIdle()
        val sent = gateway.spawnCalls.single().second
        assertEquals("bypassPermissions", sent.permissionMode)
        assertEquals("sonnet", sent.model)
    }

    /** Web `hubDefaultsPending`: Create waits until the hub's defaults have been read once. */
    @Test
    fun `Create waits for the hub's defaults`() = runTest {
        val answer = CompletableDeferred<Unit>()
        val gateway = FakeGateway().apply { hubSpawn = stockHub(); hubWait = answer }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.hubDefaultsPending)
        assertFalse(vm.uiState.value.canCreate, "nothing is created on the page's own defaults before the hub's are known")

        answer.complete(Unit)
        advanceUntilIdle()
        assertFalse(vm.uiState.value.hubDefaultsPending)
        assertTrue(vm.uiState.value.canCreate)
        assertEquals("bypassPermissions", vm.uiState.value.form.permissionMode)
    }

    /** Web: an error unlocks Create with the local defaults. */
    @Test
    fun `a hub that cannot say leaves the page on its own defaults`() = runTest {
        val gateway = FakeGateway().apply { hubThrows = ApiError(status = 500, code = "boom", body = null) }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertFalse(vm.uiState.value.hubDefaultsPending, "Create is unlocked")
        assertEquals("default", vm.uiState.value.form.permissionMode)
        assertEquals("auto", vm.uiState.value.form.model)
        assertTrue(vm.uiState.value.canCreate)

        val bare = FakeGateway().apply { hubSpawn = PeerSpawnDefaults(agent = "claude") }
        val bareVm = buildViewModel(bare, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals("default", bareVm.uiState.value.form.permissionMode, "a hub without a default mode seeds nothing more")
    }

    /** What the machine and the flavor remember from the last session made there wins, as on the web. */
    @Test
    fun `a remembered launch setting wins over the hub`() = runTest {
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                lastMachineId = "m1",
                launchSettings = mapOf("m1" to mapOf("claude" to PreferredLaunchSettings(model = "opus", permissionMode = "plan"))),
            ),
        )
        val vm = buildViewModel(FakeGateway().apply { hubSpawn = stockHub() }, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        assertEquals("plan", vm.uiState.value.form.permissionMode)
        assertEquals("opus", vm.uiState.value.form.model)
    }

    /** What the user chose before the defaults arrived is not replaced by them (web `editedPermissionRef` / `editedModelRef`). */
    @Test
    fun `what the user chose first is kept`() = runTest {
        val answer = CompletableDeferred<Unit>()
        val gateway = FakeGateway().apply { hubSpawn = stockHub(); hubWait = answer }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setPermissionMode("plan")
        vm.setModel("opus")
        answer.complete(Unit)
        advanceUntilIdle()
        assertEquals("plan", vm.uiState.value.form.permissionMode)
        assertEquals("opus", vm.uiState.value.form.model)
    }

    /** The agent picked last is sticky (web `hapi:newSession:agent`): the hub's default agent is not applied over it. */
    @Test
    fun `a sticky agent keeps the hub's default agent away`() = runTest {
        val prefs = FakePrefs(stored = NewSessionPrefsData(lastMachineId = "m1", lastAgent = "codex"))
        val vm = buildViewModel(FakeGateway().apply { hubSpawn = stockHub() }, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        assertEquals("codex", vm.uiState.value.form.agent)
        assertEquals("yolo", vm.uiState.value.form.permissionMode, "the hub's mode for Codex")
    }

    @Test
    fun `the hub's default agent is applied when none is sticky`() = runTest {
        val vm = buildViewModel(
            FakeGateway().apply { hubSpawn = stockHub().copy(agent = "codex") },
            FakeMachineStore(listOf(machine("m1"))),
            FakePrefs(),
        )
        advanceUntilIdle()
        assertEquals("codex", vm.uiState.value.form.agent)
        assertEquals("yolo", vm.uiState.value.form.permissionMode)
    }

    @Test
    fun `the agent picked last is remembered`() = runTest {
        val prefs = FakePrefs()
        val vm = buildViewModel(FakeGateway(), FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        vm.setAgent("codex")
        advanceUntilIdle()
        assertEquals("codex", prefs.stored.lastAgent)
    }

    /** A draft is the user's own form (web `restoredFromBrowseRef`): nothing is seeded into it. */
    @Test
    fun `a restored draft is not seeded`() = runTest {
        val prefs = FakePrefs(draft = NewSessionForm(machineId = "m1", directory = "/repo", permissionMode = "plan", model = "opus"))
        val vm = buildViewModel(FakeGateway().apply { hubSpawn = stockHub() }, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        assertEquals("plan", vm.uiState.value.form.permissionMode)
        assertEquals("opus", vm.uiState.value.form.model)
    }

    /**
     * ★ The defaults follow the flavor on every agent switch, each with its own modes and its own model of the
     * hub's. (A model the machine's catalog does not list is dropped on both platforms, as a remembered one is.)
     */
    @Test
    fun `the hub's defaults follow the flavor on an agent switch`() = runTest {
        val hub = PeerSpawnDefaults(agent = "claude", permissionMode = "yolo", models = mapOf("claude" to "sonnet", "codex" to "gpt-5.2-codex"))
        val vm = buildViewModel(FakeGateway().apply { hubSpawn = hub }, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        assertEquals("bypassPermissions", vm.uiState.value.form.permissionMode)

        vm.setAgent("agy")
        advanceUntilIdle()
        assertEquals("always-proceed", vm.uiState.value.form.permissionMode, "Antigravity's own YOLO")
        vm.setAgent("cursor")
        advanceUntilIdle()
        assertEquals("yolo", vm.uiState.value.form.permissionMode)
        vm.setAgent("grok")
        advanceUntilIdle()
        assertEquals("bypassPermissions", vm.uiState.value.form.permissionMode, "Grok's own: its mode is not remembered, and follows the hub on each switch")
        vm.setAgent("berry")
        advanceUntilIdle()
        assertTrue(vm.uiState.value.form.yolo, "Berry's YOLO toggle follows the hub's mode")
        vm.setAgent("claude")
        advanceUntilIdle()
        assertEquals("sonnet", vm.uiState.value.form.model, "back on Claude: the hub's model, nothing being remembered yet")
    }

    /** ★ A failed check says the page's own sentence (the web's `agentAvailabilityFailed`), never the hub's envelope:
     * on the emulator (2026-12-04 13:14) the line stood there as `HTTP 500: {"error":"RPC handler not registered: …"}`. */
    @Test
    fun `a failed check says the page's sentence, not the envelope`() = runTest {
        val gateway = FakeGateway().apply {
            availabilityThrows = ApiError(status = 500, code = "RPC handler not registered: ref-machine:agent-availability", body = null)
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()

        val error = vm.uiState.value.agentAvailabilityError
        assertEquals(NewSessionStrings().agentAvailabilityFailed, error)
        assertFalse(error.orEmpty().contains("HTTP"), "the envelope: $error")
    }

    /** While the check runs, and after it failed, no agent is listed as lacking: the web's `agentOptions` is empty then. */
    @Test
    fun `a running or failed check lists no agents`() = runTest {
        val answer = CompletableDeferred<Unit>()
        val gateway = FakeGateway().apply {
            availabilityThrows = ApiError(status = 500, code = "boom", body = null)
            availabilityWait = answer
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        // The machine is chosen and the check is on its way.
        assertTrue(vm.uiState.value.agentAvailabilityLoading)
        assertTrue(vm.uiState.value.unavailableAgents.isEmpty())
        assertFalse(vm.uiState.value.noAgentsAvailable)

        answer.complete(Unit)
        advanceUntilIdle()

        advanceUntilIdle()
        assertNotNull(vm.uiState.value.agentAvailabilityError)
        assertTrue(vm.uiState.value.unavailableAgents.isEmpty())
        assertFalse(vm.uiState.value.noAgentsAvailable)
    }

    /** Web `getMachineOptionLabel`: an online machine whose runner is skewed says so at the end of its option. */
    @Test
    fun `a skewed runner is said in the machine option`() {
        fun option(capabilities: List<String>?, active: Boolean = true): MachineOptionUi = NewSessionViewModel.machineOption(
            machine("ref").copy(
                active = active,
                metadata = MachineMetadata(
                    host = "ref-local",
                    platform = "darwin",
                    happyCliVersion = "0.36.5",
                    displayName = "Ref Mac",
                    capabilities = capabilities,
                ),
            ),
        )
        assertEquals("Ref Mac (darwin) · CLI 0.36.5", option(listOf("agent-availability", "cursor-chat-store-status")).label)
        assertFalse(option(listOf("agent-availability", "cursor-chat-store-status")).needsUpdate)
        assertTrue(option(listOf("agent-availability")).needsUpdate)
        assertTrue(option(null).needsUpdate, "a runner that said nothing is skewed")
        assertFalse(option(null, active = false).needsUpdate, "only an online one, as on the web")
        assertEquals("devbox (linux) · CLI 1.0.0", NewSessionViewModel.machineOption(machine("m1")).label)
    }

    /** Web `CLAUDE_EFFORT_OPTIONS`: the unset row reads Default, as every effort list's does. */
    @Test
    fun `claude's unset effort reads Default`() {
        assertEquals(listOf("Default", "Low", "Medium", "High", "XHigh", "Max"), NewSessionCatalogs.CLAUDE_EFFORTS.map { it.label })
    }

    // ------------------------------------------- a remembered catalog model --

    /**
     * A Claude model the form remembers (a launch default saved after a
     * create — here a value of the catalog) is kept by
     * `resolvePreferredLaunchSettings`, so every list the form can show must
     * have it as a row: the select reads the first row's label for a
     * selection no row has, i.e. "Default", while the spawn goes out with the
     * remembered model. The web's fallback (`getClaudeModelOptions` →
     * `withCurrentModelOption`) lists the current model as its own row.
     * Found by the independent review (AND-3).
     */
    private fun rememberedCatalogModel(): Pair<String, FakePrefs> {
        val gone = "src_cccccccc:made-up-gone"
        return gone to FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf("m1" to mapOf("claude" to PreferredLaunchSettings(model = gone))),
            ),
        )
    }

    /** The built-in five all stand, in their order, around whatever else the list has. */
    private fun assertTheBuiltInFiveStand(options: List<OptionItem>) {
        val builtIn = NewSessionCatalogs.CLAUDE_MODELS.map { it.value }
        assertEquals(NewSessionCatalogs.CLAUDE_MODELS, options.filter { it.value in builtIn })
    }

    private suspend fun TestScope.assertRememberedModelIsARow(vm: NewSessionViewModel, gone: String) {
        assertEquals(gone, vm.uiState.value.form.model)
        val options = vm.uiState.value.modelOptions.orEmpty()
        assertTrue(
            options.any { it.value == gone },
            "the field reads Default while the form would create on $gone; rows: ${options.map { it.value }}",
        )
        assertEquals(gone, NewSessionLogic.buildSpawnRequest(vm.uiState.value.form, codexFastTierVisible = false).model)
    }

    /**
     * The refused-create path reads the list again; when that second read
     * fails (the hub was restarted, the machine's runner did not answer),
     * the form is left on the built-in list while the pick stays the catalog
     * value: the same sight as the two tests below, reached through the code
     * the first round added (AND-3, supplementary path).
     */
    @Test
    fun `a refused create whose second read fails leaves the picked model a visible row`() = runTest {
        val big = ClaudeModelSummary(
            value = "src_bbbbbbbb:made-up-big", displayName = "Made-up Big",
            sourceId = "src_bbbbbbbb", sourceName = "gw-away",
        )
        val gateway = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(success = true, catalogRevision = 3, availableModels = listOf(ClaudeModelSummary(value = "default"), big)),
                // The read after the refusal: the hub answers that it could not list.
                ClaudeModelsResponse(success = false, error = "Not connected"),
            )
            spawnThrows = ApiError(
                status = 409, code = "model_unavailable",
                body = """{"error":"This model cannot be used on this machine (machine-offline)","code":"model_unavailable","reasonCode":"machine-offline"}""",
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs())
        advanceUntilIdle()
        vm.setModel(big.value)
        vm.setDirectory("/repo")
        advanceUntilIdle()

        vm.create()
        advanceUntilIdle()

        assertEquals("That machine is offline", vm.uiState.value.spawnError)
        assertEquals(2, gateway.claudeCalls.size)
        assertRememberedModelIsARow(vm, big.value)
    }

    /**
     * The dsh side of the refused create (the first round's own test covers
     * claude only): the page's sentence, a second read of the list, the row
     * greyed out with the hub's code, the pick kept, nothing opened.
     */
    @Test
    fun `a dsh create the hub refused says why, reads the list again, greys the row out and keeps the pick`() = runTest {
        val picked = """["hapi-bbbbbbbb","made-up-small"]"""
        val away = DshModelSummary(
            modelId = picked, name = "Made-up Small", sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = true,
        )
        val gateway = FakeGateway().apply {
            dshResults = mutableListOf(
                DshModelsResponse(
                    success = true, catalogRevision = 5,
                    availableModels = listOf(DshModelSummary(modelId = """["hapi-aaaaaaaa","made-up-big"]""", name = "Made-up Big", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true), away),
                ),
                DshModelsResponse(
                    success = true, catalogRevision = 6,
                    availableModels = listOf(
                        DshModelSummary(modelId = """["hapi-aaaaaaaa","made-up-big"]""", name = "Made-up Big", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true),
                        away.copy(available = false, unavailableReason = "machine-offline"),
                    ),
                ),
            )
            spawnThrows = ApiError(
                status = 409, code = "model_unavailable",
                body = """{"error":"This model cannot be used on this machine (machine-offline)","code":"model_unavailable","reasonCode":"machine-offline"}""",
            )
        }
        val spawnedIds = mutableListOf<String>()
        val vmScope = newVmScope()
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), FakePrefs(), scope = vmScope)
        vmScope.launch { vm.spawned.collect(spawnedIds::add) }
        advanceUntilIdle()
        vm.setAgent("dsh")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        vm.setModel(picked)
        advanceUntilIdle()
        assertEquals(1, gateway.dshCalls.size)

        vm.create()
        advanceUntilIdle()

        assertEquals(1, gateway.spawnCalls.size)
        assertEquals(picked, gateway.spawnCalls.single().second.model)
        assertTrue(spawnedIds.isEmpty(), "a refused create opened a session")
        assertEquals("That machine is offline", vm.uiState.value.spawnError)
        assertEquals(2, gateway.dshCalls.size, "the list was not read again")
        assertEquals(picked, vm.uiState.value.form.model, "the pick was moved")
        val row = vm.uiState.value.modelOptions.orEmpty().firstOrNull { it.value == picked }
        assertNotNull(row, "the picked model is not a row any more: ${vm.uiState.value.modelOptions?.map { it.value }}")
        assertFalse(row.enabled)
        assertEquals("machine-offline", row.unavailableReason)
    }

    @Test
    fun `a remembered Claude model stays a visible row when the catalog cannot be read`() = runTest {
        val (gone, prefs) = rememberedCatalogModel()
        val gateway = FakeGateway().apply { claudeThrows = ApiError(500, body = "boom") }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        // Nothing is said and the built-in list stands (as the fix intends) — but the selection must be seen.
        assertTheBuiltInFiveStand(vm.uiState.value.modelOptions.orEmpty())
        assertRememberedModelIsARow(vm, gone)
    }

    @Test
    fun `a remembered Claude model stays a visible row on a hub without the catalog`() = runTest {
        val (gone, prefs) = rememberedCatalogModel()
        val gateway = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(success = true, availableModels = listOf(ClaudeModelSummary(value = "sonnet", displayName = "Sonnet"))),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        assertEquals(1, gateway.claudeCalls.size)
        assertRememberedModelIsARow(vm, gone)
    }
    // ------------------------------------------- review 2: the dsh side of AND-3 --

    /**
     * Review 2 (the dsh side of AND-3, in the same form). A remembered dsh
     * model of the catalog (its pair) while the list cannot be read: the
     * rows are Default alone, the form still carries the pair, and a create
     * goes out with it — the field reads "Default" (the first row's label,
     * as no row has the selection) for a create on that model. Whatever the
     * form does with such a selection, the row it shows and what it sends
     * must agree: either the pair is a row, or the form is on Default.
     */
    @Test
    fun `a remembered dsh model the list cannot show is not left as a Default the create contradicts`() = runTest {
        val remembered = """["hapi-cccccccc","made-up-gone"]"""
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf("m1" to mapOf("dsh" to PreferredLaunchSettings(model = remembered))),
            ),
        )
        val gateway = FakeGateway().apply {
            // The hub could not list the machine's dsh models (its runner away): nothing says whether the pair is still a model.
            dshResults = mutableListOf(DshModelsResponse(success = false, error = "Not connected"))
            spawnThrows = ApiError(
                status = 409,
                code = "model_unavailable",
                body = """{"error":"This model cannot be used on this machine (catalog-unavailable)","code":"model_unavailable","reasonCode":"catalog-unavailable"}""",
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        vm.setAgent("dsh")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertEquals("dsh", vm.uiState.value.form.agent)

        val options = vm.uiState.value.modelOptions.orEmpty()
        val form = vm.uiState.value.form
        assertTrue(
            form.model == "auto" || options.any { it.value == form.model },
            "the field reads ${options.firstOrNull()?.label} while the form would create on ${form.model}; rows: ${options.map { it.value }}",
        )

        // What a create sends is what the form carries, whatever the field said.
        vm.create()
        advanceUntilIdle()
        assertEquals(1, gateway.spawnCalls.size)
        assertEquals(form.model.takeIf { it != "auto" }, gateway.spawnCalls.single().second.model)
    }

    /**
     * The same on a hub whose answer carries no revision (a runner answering
     * for itself) and does not have the pair: the list stands as rows and
     * the form keeps the pair it remembers — or goes to Default; either way
     * the field and the create agree.
     */
    @Test
    fun `a remembered dsh model a revision-less list does not have is not left as a Default the create contradicts`() = runTest {
        val remembered = """["hapi-cccccccc","made-up-gone"]"""
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf("m1" to mapOf("dsh" to PreferredLaunchSettings(model = remembered))),
            ),
        )
        val gateway = FakeGateway().apply {
            dshResults = mutableListOf(
                DshModelsResponse(success = true, availableModels = listOf(DshModelSummary(modelId = """["own","made-up-big"]""", name = "Made-up Big"))),
            )
        }
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        vm.setAgent("dsh")
        vm.setDirectory("/repo")
        advanceUntilIdle()
        assertEquals(1, gateway.dshCalls.size)

        val options = vm.uiState.value.modelOptions.orEmpty()
        val form = vm.uiState.value.form
        assertTrue(
            form.model == "auto" || options.any { it.value == form.model },
            "the field reads ${options.firstOrNull()?.label} while the form would create on ${form.model}; rows: ${options.map { it.value }}",
        )
    }

    // --------------------------------- review 2: a model the machine cannot use now --

    /**
     * Review 2, R2-clients-2 (the three clients' choice, as the Claude side
     * was meant to behave): a remembered dsh model of the catalog that the
     * machine cannot use now (its row greyed, `available === false`) is not
     * moved to Default behind the user's back, and is not left for Create to
     * send and the hub to refuse: the pick stays, its row is greyed with the
     * reason, Create waits, and picking a model the machine can use lets it
     * go again.
     */
    @Test
    fun `a dsh model the machine cannot use now keeps the pick, greys the row, and keeps Create from sending it`() = runTest {
        val picked = """["hapi-bbbbbbbb","made-up-small"]"""
        val other = """["hapi-aaaaaaaa","made-up-big"]"""
        val gateway = FakeGateway().apply {
            dshResults = mutableListOf(
                DshModelsResponse(
                    success = true,
                    catalogRevision = 5,
                    availableModels = listOf(
                        DshModelSummary(modelId = other, name = "Made-up Big", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true),
                        DshModelSummary(modelId = picked, name = "Made-up Small", sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false, unavailableReason = "machine-offline"),
                    ),
                ),
            )
        }
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf("m1" to mapOf("dsh" to PreferredLaunchSettings(model = picked))),
            ),
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        vm.setAgent("dsh")
        vm.setDirectory("/repo")
        advanceUntilIdle()

        assertEquals(picked, vm.uiState.value.form.model, "the pick was moved behind the user's back")
        val row = vm.uiState.value.modelOptions.orEmpty().first { it.value == picked }
        assertFalse(row.enabled)
        assertEquals("machine-offline", row.unavailableReason)
        assertEquals("machine-offline", vm.uiState.value.modelOutOfReach)
        assertFalse(vm.uiState.value.canCreate, "Create is offered for a model the machine cannot use")
        vm.create()
        advanceUntilIdle()
        assertTrue(gateway.spawnCalls.isEmpty(), "a create went out for a model the machine cannot use")

        vm.setModel(other)
        advanceUntilIdle()
        assertEquals(null, vm.uiState.value.modelOutOfReach)
        assertTrue(vm.uiState.value.canCreate)
    }

    @Test
    fun `a Claude model the machine cannot use now keeps the pick, greys the row, and keeps Create from sending it`() = runTest {
        val picked = "src_bbbbbbbb:made-up-small"
        val other = "src_aaaaaaaa:made-up-big"
        val gateway = FakeGateway().apply {
            claudeResults = mutableListOf(
                ClaudeModelsResponse(
                    success = true,
                    catalogRevision = 3,
                    availableModels = listOf(
                        ClaudeModelSummary(value = "default"),
                        ClaudeModelSummary(value = other, displayName = "Made-up Big", sourceId = "src_aaaaaaaa", sourceName = "gw-home", available = true),
                        ClaudeModelSummary(value = picked, displayName = "Made-up Small", sourceId = "src_bbbbbbbb", sourceName = "gw-away", available = false, unavailableReason = "machine-offline"),
                    ),
                ),
            )
        }
        val prefs = FakePrefs(
            stored = NewSessionPrefsData(
                launchSettings = mapOf("m1" to mapOf("claude" to PreferredLaunchSettings(model = picked))),
            ),
        )
        val vm = buildViewModel(gateway, FakeMachineStore(listOf(machine("m1"))), prefs)
        advanceUntilIdle()
        vm.setDirectory("/repo")
        advanceUntilIdle()

        assertEquals(picked, vm.uiState.value.form.model, "the pick was moved behind the user's back")
        val row = vm.uiState.value.modelOptions.orEmpty().first { it.value == picked }
        assertFalse(row.enabled)
        assertEquals("machine-offline", row.unavailableReason)
        assertEquals("machine-offline", vm.uiState.value.modelOutOfReach)
        assertFalse(vm.uiState.value.canCreate, "Create is offered for a model the machine cannot use")
        vm.create()
        advanceUntilIdle()
        assertTrue(gateway.spawnCalls.isEmpty(), "a create went out for a model the machine cannot use")

        vm.setModel(other)
        advanceUntilIdle()
        assertEquals(null, vm.uiState.value.modelOutOfReach)
        assertTrue(vm.uiState.value.canCreate)
    }
}
