package app.hapi.companion.feature.newsession

import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.CodexArchiveSessionResponse
import app.hapi.protocol.wire.CodexDesktopScriptResponse
import app.hapi.protocol.wire.CodexDesktopStatusResponse
import app.hapi.protocol.wire.CodexDesktopSyncRequest
import app.hapi.protocol.wire.CodexDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexLocalSessionsResponse
import app.hapi.protocol.wire.CodexMergeDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.PeerSpawnDefaults
import app.hapi.protocol.wire.AgyModelsResponse
import app.hapi.protocol.wire.CopilotModelsResponse
import app.hapi.protocol.wire.CursorModelsResponse
import app.hapi.protocol.wire.DshModelsResponse
import app.hapi.protocol.wire.GrokModelsResponse
import app.hapi.protocol.wire.KimiModelsResponse
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachinePathsExistsResponse
import app.hapi.protocol.wire.OpencodeModelsResponse
import app.hapi.protocol.wire.OpencodeModelVariantsResponse
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import app.hapi.protocol.wire.LocalImportResponse
import app.hapi.protocol.wire.LocalSessionsResponse
import app.hapi.protocol.wire.PiImportSessionsRequest
import app.hapi.protocol.wire.PiImportSessionsResponse
import app.hapi.protocol.wire.PiLocalSessionsResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.SpawnResponse
import app.hapi.protocol.wire.SpawnSessionRequest

/**
 * The machine endpoints the create form talks to, as a seam so JVM tests
 * drive [NewSessionViewModel] with fakes (the concrete [HapiApi] is final).
 */
interface NewSessionGateway : LocalImportGateway {
    /** `POST /api/machines/:id/spawn` — check `type`, not HTTP status. */
    suspend fun spawn(machineId: String, request: SpawnSessionRequest): SpawnResponse

    /** `POST /api/machines/:id/list-directory` (RPC-wrapped). */
    suspend fun listDirectory(
        machineId: String,
        path: String,
        includeHidden: Boolean = false,
    ): MachineListDirectoryResponse

    /** `POST /api/machines/:id/paths/exists`. */
    suspend fun pathsExist(machineId: String, paths: List<String>): MachinePathsExistsResponse

    /** `GET /api/machines/:id/agent-availability`. */
    suspend fun agentAvailability(machineId: String): AgentAvailabilityResponse

    /**
     * The hub's spawn defaults (Settings → General; `GET /api/hub-settings`'s `peerSpawnDefaults`), or null from a
     * hub that has none. The form opens on them, as the web's does (batch 44).
     */
    suspend fun hubSpawnDefaults(): PeerSpawnDefaults? = null

    /** `GET /api/machines/:id/codex-models` (RPC-wrapped; 503 `rpc_target_missing` = hide picker). */
    suspend fun codexModels(machineId: String): CodexModelsResponse

    // Flavor model catalogs for the per-agent pickers (web ref:
    // `web/src/components/NewSession/index.tsx`). All RPC-wrapped.

    /** `GET /api/machines/:id/agy-models` — [refresh] spends the once-per-load cache skip (Retry). */
    suspend fun agyModels(machineId: String, refresh: Boolean = false): AgyModelsResponse

    /** `GET /api/machines/:id/pi-models`. */
    suspend fun piModels(machineId: String): PiModelsResponse

    /**
     * `GET /api/machines/:id/claude-models` — the machine's Claude model
     * list (web `useClaudeModels` in the create form). A stand-in that does
     * not know it answers that it is unsupported: the built-in list stands.
     */
    suspend fun claudeModels(machineId: String): ClaudeModelsResponse =
        ClaudeModelsResponse(success = false, error = "Unsupported")

    /**
     * `GET /api/machines/:id/dsh-models` — machine-scoped DSH probe (spawns
     * a probe agent briefly); ids are opaque config-option values sent back
     * verbatim at spawn.
     */
    suspend fun dshModels(machineId: String): DshModelsResponse

    /** `GET /api/machines/:id/cursor-models`. */
    suspend fun cursorModels(machineId: String): CursorModelsResponse

    /** `GET /api/machines/:id/opencode-models?cwd=` — catalog is cwd-scoped. */
    suspend fun opencodeModels(machineId: String, cwd: String): OpencodeModelsResponse

    /** `GET /api/machines/:id/opencode-model-variants?cwd=` — null [cwd] omits the query. */
    suspend fun opencodeModelVariants(machineId: String, cwd: String? = null): OpencodeModelVariantsResponse

    /** `GET /api/machines/:id/grok-models?cwd=` — also probes auto-permission support. */
    suspend fun grokModels(machineId: String, cwd: String): GrokModelsResponse

    /** `GET /api/machines/:id/copilot-models?cwd=`. */
    suspend fun copilotModels(machineId: String, cwd: String): CopilotModelsResponse

    /** `GET /api/machines/:id/kimi-models?cwd=`. */
    suspend fun kimiModels(machineId: String, cwd: String): KimiModelsResponse
    /**
     * `GET /api/codex/sessions` (codex import). Soft failures arrive
     * as HTTP 200 `{success:false, sessions:[]}` — the silent-empty policy
     * lives in [CodexImportController], not here.
     */
    suspend fun getCodexSessions(
        cwd: String? = null,
        machineId: String? = null,
    ): CodexLocalSessionsResponse

    /** `POST /api/codex/sync-session` — HTTP 200 + `success:false` on failure; check the flag. */
    suspend fun syncCodexSession(sync: CodexDesktopSyncRequest): CodexDesktopScriptResponse

    /**
     * `POST /api/sessions/:id/resume` — import-at-create hands the imported
     * session back to the caller via the same resume path a reopened session
     * takes. `permissionMode` travels only when the form selected one.
     */
    suspend fun resumeSession(sessionId: String, permissionMode: String? = null): ResumeSessionResponse

    /**
     * `POST /api/codex/archive-session` — archive one local Codex
     * transcript; `machineId` is omitted from the body when null. Failure is
     * HTTP 200 `success:false`; the caller rethrows it into the dialog's red
     * archive banner.
     */
    suspend fun archiveCodexSession(
        sessionId: String,
        machineId: String? = null,
    ): CodexArchiveSessionResponse

    /**
     * `GET /api/codex/status` — `codexClientAvailable=false` means
     * the restart call must not be made (not installed / not found).
     */
    suspend fun getCodexDesktopStatus(): CodexDesktopStatusResponse

    /**
     * `POST /api/codex/duplicate-sessions` — duplicates among the
     * batch carried by [payload]; the web caller passes only `sessionIds` so
     * detection scope == execution scope.
     */
    suspend fun getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexDuplicateSessionsResponse

    /** `POST /api/codex/merge-duplicate-sessions` — execute the confirmed merge. */
    suspend fun mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexMergeDuplicateSessionsResponse

    /** `POST /api/codex/restart-desktop` — script envelope; check `success`. */
    suspend fun restartCodexDesktop(): CodexDesktopScriptResponse

    /**
     * `GET /api/pi/sessions` (pi import, slice C). Soft failures arrive as
     * HTTP 200 `{success:false, sessions:[]}` — and unlike the codex twin the
     * web Pi caller treats that as an error; that policy lives in
     * [PiImportController], not here.
     */
    suspend fun piSessions(
        cwd: String? = null,
        machineId: String? = null,
    ): PiLocalSessionsResponse

    /**
     * `POST /api/pi/import-sessions` — failures are a top-level
     * HTTP 200 `success:false` **or** per-item `results[i].error`; the caller
     * scores the batch from `results`.
     */
    suspend fun importPiSessions(payload: PiImportSessionsRequest): PiImportSessionsResponse

    /**
     * `POST /api/sessions/:id/reopen` — the pi import-at-create leg
     * reopens the imported session as-is (web `api.reopenSession`); the
     * returned id may differ from [sessionId] (superseding spawn).
     */
    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse
}

/** What a history import needs of the hub: the list, the import, and the reopen of what it made. */
interface LocalImportGateway {
    suspend fun reopenSession(sessionId: String): ReopenSessionResponse

    /**
     * `GET /api/<flavor>/sessions` — the local history of Claude, Cursor, OpenCode or DSH on the machine (web
     * `getLocalSessions`). A soft failure is HTTP 200 `success:false` with the reason in `error`; the policy
     * is [LocalImportController]'s.
     */
    suspend fun localSessions(flavor: LocalImportFlavor, cwd: String?, machineId: String?): LocalSessionsResponse =
        LocalSessionsResponse(success = false, error = "Unsupported")

    /** `POST /api/<flavor>/import-sessions` — failures are a top-level `success:false` or per-item `results[i].error`. */
    suspend fun importLocalSessions(flavor: LocalImportFlavor, request: LocalImportRequest): LocalImportResponse =
        LocalImportResponse(success = false, error = "Unsupported")
}

/** Production adapter over the hub's [HapiApi]. */
class ApiNewSessionGateway(private val api: HapiApi) : NewSessionGateway {
    override suspend fun spawn(machineId: String, request: SpawnSessionRequest): SpawnResponse =
        api.spawnSession(machineId, request)

    override suspend fun listDirectory(
        machineId: String,
        path: String,
        includeHidden: Boolean,
    ): MachineListDirectoryResponse = api.listMachineDirectory(machineId, path, includeHidden)

    override suspend fun pathsExist(machineId: String, paths: List<String>): MachinePathsExistsResponse =
        api.checkMachinePathsExist(machineId, paths)

    override suspend fun hubSpawnDefaults(): PeerSpawnDefaults? = api.getHubSettings().peerSpawnDefaults

    override suspend fun agentAvailability(machineId: String): AgentAvailabilityResponse =
        api.getMachineAgentAvailability(machineId)

    override suspend fun codexModels(machineId: String): CodexModelsResponse =
        api.getMachineCodexModels(machineId)

    override suspend fun agyModels(machineId: String, refresh: Boolean): AgyModelsResponse =
        api.getMachineAgyModels(machineId, refresh)

    override suspend fun piModels(machineId: String): PiModelsResponse =
        api.getMachinePiModels(machineId)

    override suspend fun claudeModels(machineId: String): ClaudeModelsResponse =
        api.getMachineClaudeModels(machineId)

    override suspend fun dshModels(machineId: String): DshModelsResponse =
        api.getMachineDshModels(machineId)

    override suspend fun cursorModels(machineId: String): CursorModelsResponse =
        api.getMachineCursorModels(machineId)

    override suspend fun opencodeModels(machineId: String, cwd: String): OpencodeModelsResponse =
        api.getMachineOpencodeModels(machineId, cwd)

    override suspend fun opencodeModelVariants(machineId: String, cwd: String?): OpencodeModelVariantsResponse =
        api.getMachineOpencodeModelVariants(machineId, cwd)

    override suspend fun grokModels(machineId: String, cwd: String): GrokModelsResponse =
        api.getMachineGrokModels(machineId, cwd)

    override suspend fun copilotModels(machineId: String, cwd: String): CopilotModelsResponse =
        api.getMachineCopilotModels(machineId, cwd)

    override suspend fun kimiModels(machineId: String, cwd: String): KimiModelsResponse =
        api.getMachineKimiModels(machineId, cwd)
    override suspend fun getCodexSessions(
        cwd: String?,
        machineId: String?,
    ): CodexLocalSessionsResponse = api.getCodexSessions(cwd, machineId)

    override suspend fun syncCodexSession(sync: CodexDesktopSyncRequest): CodexDesktopScriptResponse =
        api.syncCodexSession(sync)

    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse =
        api.resumeSession(sessionId, permissionMode)

    override suspend fun archiveCodexSession(
        sessionId: String,
        machineId: String?,
    ): CodexArchiveSessionResponse = api.archiveCodexSession(sessionId, machineId)

    override suspend fun getCodexDesktopStatus(): CodexDesktopStatusResponse =
        api.getCodexDesktopStatus()

    override suspend fun getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexDuplicateSessionsResponse =
        api.getCodexDuplicateSessions(payload)

    override suspend fun mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexMergeDuplicateSessionsResponse =
        api.mergeCodexDuplicateSessions(payload)

    override suspend fun restartCodexDesktop(): CodexDesktopScriptResponse =
        api.restartCodexDesktop()

    override suspend fun piSessions(
        cwd: String?,
        machineId: String?,
    ): PiLocalSessionsResponse = api.getPiSessions(cwd, machineId)

    override suspend fun importPiSessions(payload: PiImportSessionsRequest): PiImportSessionsResponse =
        api.importPiSessions(payload)

    override suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
        api.reopenSession(sessionId)

    override suspend fun localSessions(flavor: LocalImportFlavor, cwd: String?, machineId: String?): LocalSessionsResponse =
        api.getLocalSessions(flavor, cwd, machineId)

    override suspend fun importLocalSessions(flavor: LocalImportFlavor, request: LocalImportRequest): LocalImportResponse =
        api.importLocalSessions(flavor, request)
}
