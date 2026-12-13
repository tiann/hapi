package app.hapi.data.api

import app.hapi.data.clock.HubClock
import app.hapi.data.store.BotApi
import app.hapi.protocol.wire.BotDeletedResponse
import app.hapi.protocol.wire.GeminiTokenResponse
import app.hapi.protocol.wire.QwenTokenResponse
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.VoiceBackendResponse
import app.hapi.protocol.wire.VoiceTokenResponse
import app.hapi.protocol.wire.VoicesResponse
import app.hapi.protocol.wire.BotItemCommentRequest
import app.hapi.protocol.wire.BotItemEventsResponse
import app.hapi.protocol.wire.BotItemListResponse
import app.hapi.protocol.wire.BotListResponse
import app.hapi.protocol.wire.BotResponse
import app.hapi.protocol.wire.BotWorkersResponse
import app.hapi.protocol.wire.CreateBotItemRequest
import app.hapi.protocol.wire.CreateBotRequest
import app.hapi.protocol.wire.NeedsYouResponse
import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.AgentModelConfigStatusResponse
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateBotItemRequest
import app.hapi.protocol.wire.UpdateBotRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest
import app.hapi.protocol.wire.SessionReadStateRequest
import app.hapi.protocol.wire.SessionRestartAllRequest
import app.hapi.protocol.wire.SessionRestartCancelResponse
import app.hapi.protocol.wire.SessionRestartDryRun
import app.hapi.protocol.wire.SessionRestartPlanCounts
import app.hapi.protocol.wire.SessionRestartStaleJob
import app.hapi.protocol.wire.countsWithMeters
import app.hapi.protocol.wire.SessionRestartCurrentRun
import app.hapi.protocol.wire.SessionRestartRequest
import app.hapi.protocol.wire.SessionRestartResponse
import app.hapi.protocol.wire.SessionRestartRun
import app.hapi.protocol.wire.SessionRestartRunStarted
import app.hapi.protocol.wire.SessionReadStateResponse
import app.hapi.data.auth.HubUrls
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.AuthRequest
import app.hapi.protocol.wire.AuthResponse
import app.hapi.protocol.wire.AgyModelsResponse
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.ModelErrorBridgeResponse
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.DeliverQueuedMessageNowResponse
import app.hapi.protocol.wire.ForceStopRequest
import app.hapi.protocol.wire.ForceStopResponse
import app.hapi.protocol.wire.CursorChatStoreStatus
import app.hapi.protocol.wire.CodexArchiveSessionRequest
import app.hapi.protocol.wire.CodexArchiveSessionResponse
import app.hapi.protocol.wire.CodexDesktopScriptResponse
import app.hapi.protocol.wire.CodexDesktopStatusResponse
import app.hapi.protocol.wire.CodexDesktopSyncRequest
import app.hapi.protocol.wire.CodexDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexLocalSessionsResponse
import app.hapi.protocol.wire.CodexMergeDuplicateSessionsResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.CopilotModelsResponse
import app.hapi.protocol.wire.CursorModelsResponse
import app.hapi.protocol.wire.DeleteUploadRequest
import app.hapi.protocol.wire.DeleteUploadResponse
import app.hapi.protocol.wire.DenyPermissionRequest
import app.hapi.protocol.wire.FileReadResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GitCommandResponse
import app.hapi.protocol.wire.GrokModelsResponse
import app.hapi.protocol.wire.GrokReasoningEffortResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.KimiModelsResponse
import app.hapi.protocol.wire.ListDirectoryResponse
import app.hapi.protocol.wire.MachineAgentQuotasResponse
import app.hapi.protocol.wire.MachineListDirectoryRequest
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachinePathsExistsRequest
import app.hapi.protocol.wire.MachinePathsExistsResponse
import app.hapi.protocol.wire.MachinesResponse
import app.hapi.protocol.wire.RestartRunnerResponse
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OpencodeModelsResponse
import app.hapi.protocol.wire.OpencodeModelVariantsResponse
import app.hapi.protocol.wire.OpencodeReasoningEffortResponse
import app.hapi.protocol.wire.BranchConversationRequest
import app.hapi.protocol.wire.BranchConversationResponse
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.DshModelsResponse
import app.hapi.protocol.wire.HermesModelsResponse
import app.hapi.protocol.wire.ZcodeModelsResponse
import app.hapi.protocol.wire.PiImportSessionsRequest
import app.hapi.protocol.wire.LocalImportFlavor
import app.hapi.protocol.wire.LocalImportRequest
import app.hapi.protocol.wire.LocalImportResponse
import app.hapi.protocol.wire.LocalSessionsResponse
import app.hapi.protocol.wire.PiImportSessionsResponse
import app.hapi.protocol.wire.PiLocalSessionsResponse
import app.hapi.protocol.wire.PasskeyListResponse
import app.hapi.protocol.wire.PasskeyLoginResponse
import app.hapi.protocol.wire.PasskeyLoginVerifyRequest
import app.hapi.protocol.wire.PasskeyOptionsRequest
import app.hapi.protocol.wire.PasskeyRegisterVerifyRequest
import app.hapi.protocol.wire.QueuedStateRequest
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.CreateSessionTaskRequest
import app.hapi.protocol.wire.SessionTaskDeleteResponse
import app.hapi.protocol.wire.SessionTaskListResponse
import app.hapi.protocol.wire.SessionTaskResponse
import app.hapi.protocol.wire.SessionTaskRunListResponse
import app.hapi.protocol.wire.UpdateSessionTaskRequest
import app.hapi.protocol.wire.toJson
import app.hapi.protocol.wire.RegisterDeviceRequest
import app.hapi.protocol.wire.RenameMachineRequest
import app.hapi.protocol.wire.AttachedJob
import app.hapi.protocol.wire.ClearStaleSessionJobRequest
import app.hapi.protocol.wire.ForkBoundary
import app.hapi.protocol.wire.ForkConversationRequest
import app.hapi.protocol.wire.ForkConversationResponse
import app.hapi.protocol.wire.ForkPreviewRequest
import app.hapi.protocol.wire.ForkPreviewResponse
import app.hapi.protocol.wire.SetSessionTranslateInputRequest
import app.hapi.protocol.wire.ExternalRefsResponse
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.GithubPrExternalRef
import app.hapi.protocol.wire.UpdateFeaturesRequest
import app.hapi.protocol.wire.UpsertExternalRefRequest
import app.hapi.protocol.wire.HubSettingsResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.ResumeSessionRequest
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RewindConversationRequest
import app.hapi.protocol.wire.RewindConversationResponse
import app.hapi.protocol.wire.ScratchlistEntriesResponse
import app.hapi.protocol.wire.ScratchlistSessionIdsResponse
import app.hapi.protocol.wire.ScratchlistEntryCreateRequest
import app.hapi.protocol.wire.ScratchlistEntryResponse
import app.hapi.protocol.wire.ScratchlistEntryUpdateRequest
import app.hapi.protocol.wire.ScratchlistLimitsResponse
import app.hapi.protocol.wire.ScratchlistUploadResponse
import app.hapi.protocol.wire.SESSION_EXPORT_SCHEMA_VERSION
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SessionContentMatchesResponse
import app.hapi.protocol.wire.SessionContentSearchRequest
import app.hapi.protocol.wire.SessionContentSearchResponse
import app.hapi.protocol.wire.SessionExportResponse
import app.hapi.protocol.wire.SessionResponse
import app.hapi.protocol.wire.SessionJobsResponse
import app.hapi.protocol.wire.SessionsResponse
import app.hapi.protocol.wire.SetSessionPinRequest
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.SessionTitleSuggestionResponse
import app.hapi.protocol.wire.SkillsResponse
import app.hapi.protocol.wire.SlashCommandsResponse
import app.hapi.protocol.wire.SpawnResponse
import app.hapi.protocol.wire.SpawnSessionRequest
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.RealtimeTranscriptionTokenRequest
import app.hapi.protocol.wire.RealtimeTranscriptionTokenResponse
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import app.hapi.protocol.wire.UnregisterDeviceRequest
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import app.hapi.protocol.wire.UpdateSessionSummaryRequest
import app.hapi.protocol.wire.AbortChunkedUploadResponse
import app.hapi.protocol.wire.InitChunkedUploadRequest
import app.hapi.protocol.wire.InitChunkedUploadResponse
import app.hapi.protocol.wire.SingleMessageResponse
import app.hapi.protocol.wire.UploadChunkResponse
import app.hapi.protocol.wire.UploadFileRequest
import app.hapi.protocol.wire.UploadFileResponse
import app.hapi.protocol.wire.UsageQuotasResponse
import app.hapi.protocol.wire.UsageSummaryResponse
import app.hapi.protocol.wire.VisibilityRequest
import java.io.IOException
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/** Raw generated-image payload (`GET /api/sessions/:id/generated-images/:imageId`). */
class GeneratedImage(
    val bytes: ByteArray,
    /** `Content-Type` response header, e.g. `image/png`. */
    val mimeType: String?,
)

/**
 * A message attachment's inline preview bytes
 * (`GET /api/sessions/:id/messages/:messageId/attachments/:attachmentId/preview`):
 * the hub serves the image the message page left out, typed as an image.
 */
class MessageAttachmentPreview(
    val bytes: ByteArray,
    /** `Content-Type` response header, e.g. `image/jpeg`. */
    val mimeType: String?,
)

/** Raw scratchlist-attachment payload (`GET /api/sessions/:id/scratchlist/attachments/:attachmentId`). */
class ScratchlistAttachmentFile(
    val bytes: ByteArray,
    /** `Content-Type` response header (stored attachment metadata). */
    val mimeType: String?,
)

/**
 * Typed REST surface of one hub — plain OkHttp + kotlinx.serialization
 * ([HapiJson]), one suspend method per endpoint, all funneled through
 * [request]. Paths/queries/bodies per `docs/api/client-contract/rest.md`;
 * `web/src/api/client.ts` is the reference consumer.
 *
 * - [client] carries `AuthInterceptor` + `TokenAuthenticator` (silent 401
 *   re-auth); every `/api` method uses it.
 * - [imageClient] is [client] plus a disk `Cache` for the immutable
 *   generated-image bytes (the hub sends `ETag` + `immutable`, so OkHttp
 *   revalidates with `If-None-Match` and answers 304s from disk).
 * - [authClient] is the bare client: `POST /api/auth` (unauthenticated by
 *   definition, and must not recurse into the authenticator) and `GET /health`
 *   (outside `/api`, no auth).
 *
 * Non-2xx responses throw [ApiError]. RPC-wrapped endpoints (slash-commands,
 * skills, uploads, list-directory, spawn, …) can also fail with HTTP 200 +
 * `{success: false}` — callers must check the envelope
 * (`docs/api/client-contract/errors.md#rpc-wrapped-endpoints`).
 */
class HapiApi internal constructor(
    baseUrl: HttpUrl,
    private val client: OkHttpClient,
    private val imageClient: OkHttpClient = client,
    private val authClient: OkHttpClient = client,
    internal val callTimeouts: HapiCallTimeouts = HapiCallTimeouts.DEFAULT,
    private val uploadRetryDelayMs: suspend (Long) -> Unit = { delay(it) },
    /**
     * The hub's clock, sampled from `GET /api/sessions`'s `serverTime` (web
     * `ApiClient.getSessions`): a reservation is taken before the request and the
     * answer observed against it. Null keeps this client's answers unsampled (tests).
     */
    private val hubClock: HubClock? = null,
) : ChatSessionApi, SessionTasksApi, BotApi, ModelCatalogApi, VoiceApi {
    /** Public production entry point: cleartext hub origins are rejected. */
    constructor(
        hubUrl: String,
        client: OkHttpClient,
        imageClient: OkHttpClient = client,
        authClient: OkHttpClient = client,
        hubClock: HubClock? = null,
    ) : this(
        baseUrl = requireHttpsBaseUrl(hubUrl),
        client = client,
        imageClient = imageClient,
        authClient = authClient,
        callTimeouts = HapiCallTimeouts.DEFAULT,
        hubClock = hubClock,
    )

    private val baseUrl: HttpUrl = baseUrl.newBuilder()
        .encodedPath("/")
        .query(null)
        .fragment(null)
        .build()

    /** Normalized hub origin this instance talks to. */
    val hubUrl: String = baseUrl.toString().removeSuffix("/")

    /** Short-timeout client for `POST /api/visibility` (shares pool & dispatcher). */
    internal val visibilityClient: OkHttpClient = client.newBuilder()
        .callTimeout(callTimeouts.visibilityMs, TimeUnit.MILLISECONDS)
        .build()

    /** Message page / context fetch client (20 s total call timeout, shares pool & dispatcher). */
    internal val messagesClient: OkHttpClient = client.newBuilder()
        .callTimeout(callTimeouts.messagesMs, TimeUnit.MILLISECONDS)
        .build()

    /** Regular write operations client (30 s total call timeout, shares pool & dispatcher). */
    internal val writeClient: OkHttpClient = client.newBuilder()
        .callTimeout(callTimeouts.writeMs, TimeUnit.MILLISECONDS)
        .build()

    /**
     * Model switch client (40 s total call timeout, and a read timeout of at least that; shares pool & dispatcher).
     * Longer than [writeClient] because the hub's `POST /sessions/:id/model`
     * answers no earlier than the session's process does: up to its 4 s
     * capability wait plus the 30 s deadline of the config RPC it sends
     * (`SyncEngine.CAPABILITY_WAIT_MS` + `DEFAULT_RPC_TIMEOUT_MS`). A client
     * that gave up at 30 s reported a switch as not confirmed while the hub
     * went on to apply it (MS-hubclients-1).
     */
    internal val modelSwitchClient: OkHttpClient = client.newBuilder()
        // The budget is the tier's own, as the archive tier's is: a read timeout of the client it is built from that is
        // under it would end the wait first — as a SocketTimeoutException, which is not the "no answer within N s" of a
        // call timeout, and would come before the hub's answer to its longest ordinary path.
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.modelSwitchMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.modelSwitchMs, TimeUnit.MILLISECONDS)
        .build()

    /** Auth write operations client (`POST /api/auth`, passkey login, 30 s total call timeout). */
    private val authWriteClient: OkHttpClient = authClient.newBuilder()
        .callTimeout(callTimeouts.writeMs, TimeUnit.MILLISECONDS)
        .build()

    /** Archive operations client (120 s total call timeout & read timeout, shares pool & dispatcher). */
    internal val archiveClient: OkHttpClient = client.newBuilder()
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.archiveMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.archiveMs, TimeUnit.MILLISECONDS)
        .build()

    /**
     * Catalog recollect client (180 s total call timeout & read timeout, shares pool & dispatcher).
     * The hub asks every online machine in turn and answers only once they have all reported,
     * so this one waits out a whole fleet rather than one machine.
     */
    internal val catalogCollectClient: OkHttpClient = client.newBuilder()
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.catalogCollectMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.catalogCollectMs, TimeUnit.MILLISECONDS)
        .build()

    /** Exempt client for large uploads / exports (no call timeout, shares pool & dispatcher). */
    internal val exemptClient: OkHttpClient = client.newBuilder()
        .callTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    // ---------------------------------------------------------------- core --

    private enum class CallTimeoutTier {
        /** GET uses the passed client as-is; non-GET writes apply the 30 s write callTimeout. */
        DEFAULT,
        /** Message page / context fetches (20 s). */
        MESSAGES,
        /** Archive endpoints (120 s). */
        ARCHIVE,
        /** Visibility heartbeats (5 s). */
        VISIBILITY,
        /** Model switches: outlast the hub's 4 s capability wait + 30 s config RPC (40 s). */
        MODEL_SWITCH,
        /** Recollecting every online machine's model list from the settings page (180 s). */
        CATALOG_COLLECT,
        /** Large uploads / exports (exempt from callTimeout). */
        EXEMPT,
    }

    private fun resolveClientAndTimeout(
        method: String,
        base: OkHttpClient,
        tier: CallTimeoutTier,
    ): Pair<OkHttpClient, Long?> = when (tier) {
        CallTimeoutTier.MESSAGES -> messagesClient to callTimeouts.messagesMs
        CallTimeoutTier.ARCHIVE -> archiveClient to callTimeouts.archiveMs
        CallTimeoutTier.VISIBILITY -> visibilityClient to callTimeouts.visibilityMs
        CallTimeoutTier.MODEL_SWITCH -> modelSwitchClient to callTimeouts.modelSwitchMs
        CallTimeoutTier.CATALOG_COLLECT -> catalogCollectClient to callTimeouts.catalogCollectMs
        CallTimeoutTier.EXEMPT -> exemptClient to null
        CallTimeoutTier.DEFAULT -> {
            if (method.equals("GET", ignoreCase = true)) {
                base to base.callTimeoutMillis.takeIf { it > 0 }?.toLong()
            } else {
                val writeTarget = if (base === authClient) authWriteClient else writeClient
                writeTarget to callTimeouts.writeMs
            }
        }
    }

    private suspend fun executeRaw(
        method: String,
        url: HttpUrl,
        body: RequestBody?,
        baseClient: OkHttpClient,
        tier: CallTimeoutTier,
        cancellableBodyRead: Boolean = false,
    ): String = executeRawWith(method, url, body, baseClient, tier, cancellableBodyRead, ::readResponseText)

    /** [executeRaw] with the response read whole by [read] — status included, for an endpoint that reads the hub's refusal as its answer. */
    private suspend fun <T> executeRawWith(
        method: String,
        url: HttpUrl,
        body: RequestBody?,
        baseClient: OkHttpClient,
        tier: CallTimeoutTier,
        cancellableBodyRead: Boolean,
        read: (Response) -> T,
    ): T {
        val (callClient, timeoutMs) = resolveClientAndTimeout(method, baseClient, tier)
        val request = Request.Builder().url(url).method(method, body).build()
        val call = callClient.newCall(request)
        try {
            if (cancellableBodyRead) {
                // That path reads the body itself and only ever yields its text.
                @Suppress("UNCHECKED_CAST")
                return call.awaitResponseText() as T
            }
            return call.await().use(read)
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: IOException) {
            currentCoroutineContext().ensureActive()
            val timedOut = timeoutMs != null && timeoutMs > 0L && (
                (error is InterruptedIOException && error !is SocketTimeoutException && error.message == "timeout") ||
                    call.isCanceled()
                )
            if (timedOut) {
                throw RequestTimedOutException(((timeoutMs!! + 999L) / 1_000L).coerceAtLeast(1L))
            }
            throw error
        }
    }

    /**
     * Shared transport: build → await → status check → decode. `Unit` reads
     * skip decoding (the many `{ok: true}` bodies carry no information beyond
     * 2xx). OkHttp follows the request's `Accept-Encoding: gzip` default, so
     * hub-gzipped JSON is decompressed transparently.
     */
    @Suppress("UNCHECKED_CAST")
    private suspend inline fun <reified T> request(
        method: String,
        url: HttpUrl,
        body: RequestBody? = null,
        client: OkHttpClient = this.client,
        tier: CallTimeoutTier = CallTimeoutTier.DEFAULT,
        cancellableBodyRead: Boolean = false,
    ): T {
        val text: String = executeRaw(method, url, body, client, tier, cancellableBodyRead)
        return if (T::class == Unit::class) Unit as T else HapiJson.decodeFromString(text)
    }

    /** [request] without decoding: the 2xx body text verbatim (WebAuthn options pass-through). */
    private suspend fun requestText(
        method: String,
        url: HttpUrl,
        body: RequestBody? = null,
        client: OkHttpClient = this.client,
        tier: CallTimeoutTier = CallTimeoutTier.DEFAULT,
    ): String = executeRaw(method, url, body, client, tier)

    /** URL builder; each segment is percent-encoded (`encodeURIComponent` twin). */
    private fun url(vararg segments: String): HttpUrl.Builder =
        baseUrl.newBuilder().apply { segments.forEach(::addPathSegment) }

    private inline fun <reified T> T.toJsonBody(): RequestBody =
        HapiJson.encodeToString(this).toRequestBody(JSON_MEDIA_TYPE)

    private fun jsonBody(element: JsonElement): RequestBody =
        element.toString().toRequestBody(JSON_MEDIA_TYPE)

    // ------------------------------------------------------ health & auth --

    /** `GET /health` — no auth, outside `/api`. */
    suspend fun health(): HubHealthResponse =
        request("GET", url("health").build(), client = authClient)

    /**
     * `POST /api/auth` — exchanges the pairing access token for a 4-hour JWT.
     * Initial pairing entry point; steady-state refresh belongs to
     * `TokenAuthenticator`. 401 here means the token was rejected (re-pair).
     */
    suspend fun authenticate(accessToken: String): AuthResponse =
        request("POST", url("api", "auth").build(), AuthRequest(accessToken = accessToken).toJsonBody(), authClient)

    // ------------------------------------------------------------ passkeys --
    // Native passkeys use the shared RP ID `auth.hapi.run`; every call sends
    // `{"client":"native"}` and exchanges base64url WebAuthn JSON with the
    // platform credential provider. Hub: `hub/src/web/routes/passkey.ts`.

    /**
     * `POST /api/passkey/register/options` (JWT required) — `PublicKeyCredentialCreationOptionsJSON`.
     * Returned verbatim: Credential Manager takes it as `requestJson`.
     */
    suspend fun passkeyRegisterOptions(): String =
        requestText(
            "POST",
            url("api", "passkey", "register", "options").build(),
            PasskeyOptionsRequest.Native.toJsonBody(),
        )

    /**
     * `POST /api/passkey/register/verify` — stores the credential under the
     * caller's namespace. Errors: 400 `Passkey challenge expired` /
     * `Passkey verification failed`, 409 `Passkey already registered`.
     */
    suspend fun passkeyRegisterVerify(response: JsonObject, name: String?): Unit =
        request<Unit>(
            "POST",
            url("api", "passkey", "register", "verify").build(),
            PasskeyRegisterVerifyRequest(response = response, name = name).toJsonBody(),
        )

    /**
     * `POST /api/passkey/login/verify` (no JWT) — JWT + passkey session. The
     * assertion signs a client-generated challenge
     * (`NativePasskeys.nativeLoginOptions`); there is no options request.
     */
    suspend fun passkeyLoginVerify(response: JsonObject): PasskeyLoginResponse =
        request(
            "POST",
            url("api", "passkey", "login", "verify").build(),
            PasskeyLoginVerifyRequest(response = response).toJsonBody(),
            authClient,
        )

    /** `GET /api/passkeys` — the caller's namespace passkeys, native and web. */
    suspend fun getPasskeys(): PasskeyListResponse =
        request("GET", url("api", "passkeys").build())

    /** `DELETE /api/passkeys/:id` — revokes the passkey and its sessions; 404 when gone. */
    suspend fun deletePasskey(id: String) {
        request<Unit>("DELETE", url("api", "passkeys", id).build())
    }

    // ------------------------------------------------------------ sessions --

    /**
     * `GET /api/sessions?view=slim&jobStates=true` — `order = "updatedAt"` for pure recency.
     *
     * `jobStates=true` asks the hub for its own verdict beside each row
     * (`attachedJobState` + `attachedJobLiveUntil`, web `getSessions`): "busy?" and
     * "clearable?" answered once, by the hub, instead of re-derived per client from a
     * heartbeat and the phone's clock (`SessionJobVerdict` ages the answer). A request
     * that did not opt in gets the bytes it got before, which is why the switch is
     * explicit; a hub older than it ignores the parameter and the row answers from the
     * shared predicate.
     *
     * The answer's `serverTime` is a clock sample (web `getSessions`): the reservation is taken
     * before the request, so an answer that took a while is still placed correctly against a
     * newer one that landed while it was on the wire.
     */
    suspend fun getSessions(limit: Int? = null, order: String? = null): SessionsResponse {
        val target = url("api", "sessions").apply {
            addQueryParameter("view", "slim")
            addQueryParameter("jobStates", "true")
            limit?.let { addQueryParameter("limit", it.toString()) }
            order?.let { addQueryParameter("order", it) }
        }
        val reservation = hubClock?.beginSample()
        val response: SessionsResponse = request("GET", target.build())
        val serverTime = response.serverTime
        if (serverTime != null && reservation != null) hubClock.observe(serverTime, reservation)
        return response
    }

    /** `POST /api/sessions/content-search` — scoped search, batched for large scopes. */
    suspend fun searchSessionContent(query: String, limit: Int, sessionIds: List<String>): SessionContentSearchResponse {
        val normalizedQuery = query.trim()
        val scope = sessionIds.map { it.trim() }.filter { it.isNotEmpty() }.distinct()
        val chunks = SessionContentSearchChunking.chunkSessionIds(scope)
        val target = url("api", "sessions", "content-search").build()
        suspend fun postChunk(ids: List<String>): SessionContentSearchResponse =
            request(
                "POST",
                target,
                SessionContentSearchRequest(normalizedQuery, limit, ids).toJsonBody(),
                cancellableBodyRead = true,
            )

        if (chunks.size <= 1) return postChunk(chunks.firstOrNull().orEmpty())

        val responses = coroutineScope {
            val permits = Semaphore(4)
            chunks.map { chunk -> async { permits.withPermit { postChunk(chunk) } } }.awaitAll()
        }
        // Apply the hub's limit bounds to the combined result, not just to each chunk.
        return SessionContentSearchChunking.merge(responses, limit.coerceIn(1, 100))
    }

    override suspend fun searchSessionContentMatches(
        sessionId: String,
        query: String,
        limit: Int,
    ): SessionContentMatchesResponse {
        val target = url("api", "sessions", sessionId, "content-search").apply {
            addQueryParameter("query", query.trim())
            addQueryParameter("limit", limit.toString())
        }
        return request("GET", target.build(), cancellableBodyRead = true)
    }

    /** `GET /api/sessions/:id`. */
    suspend fun updateSessionReadState(sessionId: String, state: SessionReadStateRequest): SessionReadStateResponse =
        request("PUT", url("api", "sessions", sessionId, "read-state").build(), state.toJsonBody())

    suspend fun getSession(sessionId: String): SessionResponse =
        request("GET", url("api", "sessions", sessionId).build())

    /**
     * `GET /api/sessions/:id/export[?force=true]` — 200 answers either the
     * full payload ([SessionExportResponse.Full], raw element kept for the
     * JSON outlet) or the over-limit warning (unforced requests past the
     * message threshold). The 413 hard cap still throws [ApiError] with code
     * `session_export_too_large`; parse details via
     * [app.hapi.protocol.wire.SessionExportTooLarge.fromBody].
     */
    suspend fun getSessionExport(sessionId: String, force: Boolean = false): SessionExportResponse {
        val target = url("api", "sessions", sessionId, "export").apply {
            if (force) addQueryParameter("force", "true")
        }
        val parsed = SessionExportResponse.from(
            request<JsonElement>("GET", target.build(), tier = CallTimeoutTier.EXEMPT),
        )
        if (parsed is SessionExportResponse.Full &&
            parsed.export.schemaVersion != SESSION_EXPORT_SCHEMA_VERSION
        ) {
            // zod's literal(2) rejects mismatches loudly; mirror that.
            throw SerializationException(
                "Unsupported session export schema version ${parsed.export.schemaVersion}",
            )
        }
        return parsed
    }

    /**
     * `GET /api/sessions/:id/messages`. Cursors are `(seq, at)` pairs that
     * always travel together; `epoch` accompanies the `after` cursor and a
     * mismatch makes the hub answer the latest page with `reset: true`
     * (`docs/api/client-contract/pagination.md`). Parameters pass through
     * unvalidated, like the web reference — the hub 400s bad combinations.
     */
    suspend fun getMessages(
        sessionId: String,
        limit: Int? = null,
        beforeSeq: Long? = null,
        beforeAt: Long? = null,
        afterSeq: Long? = null,
        afterAt: Long? = null,
        untilSeq: Long? = null,
        untilAt: Long? = null,
        epoch: Long? = null,
        minConversation: Int? = null,
        withRowHashes: Boolean = false,
        rowHashes: Boolean = false,
        knownEpoch: Long? = null,
        manifestAnyEpoch: Boolean = false,
        ids: List<String>? = null,
        previewMode: Boolean = false,
    ): MessagesResponse {
        val target = url("api", "sessions", sessionId, "messages").apply {
            beforeAt?.let { addQueryParameter("beforeAt", it.toString()) }
            beforeSeq?.let { addQueryParameter("beforeSeq", it.toString()) }
            afterAt?.let { addQueryParameter("afterAt", it.toString()) }
            afterSeq?.let { addQueryParameter("afterSeq", it.toString()) }
            untilAt?.let { addQueryParameter("untilAt", it.toString()) }
            untilSeq?.let { addQueryParameter("untilSeq", it.toString()) }
            epoch?.let { addQueryParameter("epoch", it.toString()) }
            limit?.let { addQueryParameter("limit", it.toString()) }
            minConversation?.let { addQueryParameter("minConversation", it.toString()) }
            if (withRowHashes) addQueryParameter("withRowHashes", "1")
            if (rowHashes) addQueryParameter("rowHashes", "1")
            knownEpoch?.let { addQueryParameter("knownEpoch", it.toString()) }
            if (manifestAnyEpoch) addQueryParameter("manifestAnyEpoch", "1")
            if (!ids.isNullOrEmpty()) addQueryParameter("ids", ids.joinToString(","))
            if (previewMode) addQueryParameter("previewMode", "1")
        }
        return request("GET", target.build(), tier = CallTimeoutTier.MESSAGES)
    }

    /** [MessagesApi] seam over [getMessages] — the window store's transport. */
    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse = when (query) {
        is MessagesQuery.Latest -> getMessages(
            sessionId,
            limit = query.limit,
            minConversation = query.minConversation,
            withRowHashes = true,
            previewMode = query.previewMode,
        )
        is MessagesQuery.Manifest -> getMessages(
            sessionId,
            limit = query.limit,
            withRowHashes = true,
            rowHashes = true,
            knownEpoch = query.knownEpoch,
            manifestAnyEpoch = query.manifestAnyEpoch,
        )
        is MessagesQuery.ByIds -> getMessages(
            sessionId,
            limit = query.limit,
            withRowHashes = true,
            knownEpoch = query.knownEpoch,
            ids = query.ids,
            previewMode = query.previewMode,
        )
        is MessagesQuery.Before -> getMessages(
            sessionId,
            limit = query.limit,
            beforeSeq = query.beforeSeq,
            beforeAt = query.beforeAt,
            withRowHashes = true,
            previewMode = query.previewMode,
        )
        is MessagesQuery.After -> getMessages(
            sessionId,
            limit = query.limit,
            afterSeq = query.afterSeq,
            afterAt = query.afterAt,
            untilSeq = query.untilSeq,
            untilAt = query.untilAt,
            epoch = query.epoch,
            withRowHashes = true,
            previewMode = query.previewMode,
        )
    }

    /**
     * `GET /api/sessions/:id/messages/:messageId/context` — a bounded history
     * window centered on one message, or null when it does not resolve
     * ([MessagesApi] seam over the same call — the recovery sweep's
     * transport).
     */
    override suspend fun getMessageContext(sessionId: String, messageId: String): MessageContextResponse? =
        request("GET", url("api", "sessions", sessionId, "messages", messageId, "context").build(), tier = CallTimeoutTier.MESSAGES)

    /**
     * `GET /api/sessions/:id/messages/:messageId` — fetches one full,
     * untruncated message (`R3-12`) for on-demand expansion of `previewMode=1`
     * rows. Returns `null` on 404 (older hub or pruned message) so callers
     * degrade gracefully without error banners.
     */
    override suspend fun getMessage(sessionId: String, messageId: String): SingleMessageResponse? = try {
        request(
            "GET",
            url("api", "sessions", sessionId, "messages", messageId).build(),
            tier = CallTimeoutTier.MESSAGES,
        )
    } catch (error: ApiError) {
        if (error.status == 404) null else throw error
    }

    /**
     * `GET /api/sessions/:id/messages/:messageId/attachments/:attachmentId/preview`
     * — the inline image preview a message page left out (`hasPreview`). Raw
     * bytes on [imageClient]: the hub serves them `private, immutable`, so a
     * repeat look is a disk hit and never a second round-trip.
     */
    override suspend fun messageAttachmentPreview(
        sessionId: String,
        messageId: String,
        attachmentId: String,
    ): MessageAttachmentPreview {
        val target = url("api", "sessions", sessionId, "messages", messageId, "attachments", attachmentId, "preview").build()
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            MessageAttachmentPreview(
                bytes = response.body?.bytes() ?: ByteArray(0),
                mimeType = response.header("Content-Type"),
            )
        }
    }

    /**
     * `POST /api/sessions/:id/messages` — responds `{ok: true}` only; the
     * message itself arrives via SSE (`message-received`), reconciled by
     * `localId`.
     */
    override suspend fun sendMessage(sessionId: String, message: SendMessageRequest) {
        request<Unit>("POST", url("api", "sessions", sessionId, "messages").build(), message.toJsonBody())
    }

    /** `DELETE /api/sessions/:id/messages/:messageId` — cancel a queued message. */
    override suspend fun cancelMessage(sessionId: String, messageId: String): CancelMessageResponse =
        request("DELETE", url("api", "sessions", sessionId, "messages", messageId).build())

    /** The same, `?automatic=1`: the page's own and not the user's hand (see [ChatSessionApi]). */
    override suspend fun cancelMessageOfThePage(sessionId: String, messageId: String): CancelMessageResponse =
        request(
            "DELETE",
            url("api", "sessions", sessionId, "messages", messageId).build().newBuilder().setQueryParameter("automatic", "1").build(),
        )

    override suspend fun retryIndeterminateMessage(sessionId: String, messageId: String): RetryIndeterminateMessageResponse =
        request("POST", url("api", "sessions", sessionId, "messages", messageId, "retry").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/messages/:messageId/steer`. */
    override suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse =
        request("POST", url("api", "sessions", sessionId, "messages", messageId, "steer").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/messages/:messageId/deliver-now` — the row's "send now". */
    override suspend fun deliverQueuedMessageNow(sessionId: String, messageId: String): DeliverQueuedMessageNowResponse =
        request("POST", url("api", "sessions", sessionId, "messages", messageId, "deliver-now").build(), EMPTY_JSON)

    /** The send, read: the hub's `cancelledBeforeArrival` says it took nothing in (web `cancelledBeforeArrival`). */
    override suspend fun postMessage(sessionId: String, message: SendMessageRequest): Boolean {
        val answer: JsonElement = request("POST", url("api", "sessions", sessionId, "messages").build(), message.toJsonBody())
        val turnedAway = (answer as? JsonObject)?.get("cancelledBeforeArrival") as? JsonPrimitive
        return turnedAway?.content != "true"
    }

    /** `POST /api/sessions/:id/messages/queued-state` — resync optimistic sends after reconnect. */
    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "messages", "queued-state").build(),
            QueuedStateRequest(localIds).toJsonBody(),
        )

    // ------------------------------------------------------ session tasks --
    // The session's repeat and queue tasks (`SessionTasksApi`); the web's `listSessionTasks` … `listSessionTaskRuns`.
    // A hub without the routes answers 404, which [app.hapi.data.store.SessionTaskStore] tells from a failed read.

    override suspend fun listSessionTasks(sessionId: String): SessionTaskListResponse =
        request("GET", url("api", "sessions", sessionId, "tasks").build())

    override suspend fun createSessionTask(sessionId: String, request: CreateSessionTaskRequest): SessionTaskResponse =
        request("POST", url("api", "sessions", sessionId, "tasks").build(), request.toJsonBody())

    // (`body`, not the interface's `request`: the name is the transport's here.)
    override suspend fun updateSessionTask(sessionId: String, taskId: String, body: UpdateSessionTaskRequest): SessionTaskResponse =
        // The body is built by hand: a run limit removed is a `null` on purpose, which the app's JSON would leave out.
        request("PATCH", url("api", "sessions", sessionId, "tasks", taskId).build(), jsonBody(body.toJson()))

    /** Sends the task's next prompt now. The hub answers 409 `prompt_pending` while one of its prompts waits. */
    override suspend fun runSessionTaskNow(sessionId: String, taskId: String): SessionTaskResponse =
        request("POST", url("api", "sessions", sessionId, "tasks", taskId, "run").build(), EMPTY_JSON)

    override suspend fun deleteSessionTask(sessionId: String, taskId: String): SessionTaskDeleteResponse =
        request("DELETE", url("api", "sessions", sessionId, "tasks", taskId).build())

    override suspend fun listSessionTaskRuns(sessionId: String, limit: Int?): SessionTaskRunListResponse {
        val path = url("api", "sessions", sessionId, "tasks", "history")
        if (limit != null) path.addQueryParameter("limit", limit.toString())
        return request("GET", path.build())
    }

    /** `POST /api/sessions/:id/clear` — shared sessions; returns an independent root. */
    override suspend fun clearConversation(sessionId: String): ResumeSessionResponse =
        request("POST", url("api", "sessions", sessionId, "clear").build(), EMPTY_JSON)

    /** CLI validates the proposal, switches to Default, then queues implementation. */
    override suspend fun implementCodexPlan(sessionId: String, planId: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "codex", "plan", "implement").build(),
            jsonBody(buildJsonObject { put("planId", planId) }),
        )
    }

    /** `POST /api/sessions/:id/abort` — active sessions only. */
    override suspend fun abortSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "abort").build(), EMPTY_JSON)
    }

    /** `POST /api/sessions/:id/force-stop` — says which way the stop went. */
    override suspend fun forceStopSession(sessionId: String, request: ForceStopRequest): ForceStopResponse =
        this.request("POST", url("api", "sessions", sessionId, "force-stop").build(), request.toJsonBody())

    /** `POST /api/sessions/:id/switch` — hand a terminal-controlled session to remote control. */
    override suspend fun switchSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "switch").build(), EMPTY_JSON)
    }

    // ------------------------------------------------------- restart a session --
    // 2026-12-10, web `web/src/api/client.ts` (`restartSession` … `cancelSessionRestartRun`).
    // A restart of one session is answered with what it came to (200, or the refusal's own status
    // and body — a session left alone is not a failure); a restart of many is a run the hub carries
    // out itself and this only watches. The hub's own budget for one session is 90 s, so the writes
    // are exempt from the client's callTimeout, as the web's `timeoutMs: null` is.

    /**
     * `POST /api/sessions/:id/restart` — the session's process is ended and the
     * session opened again in a process of the build its machine's runner starts
     * now. `includeBusy` is the operator's word that a turn in flight goes too.
     */
    suspend fun restartSession(
        sessionId: String,
        request: SessionRestartRequest = SessionRestartRequest(),
    ): SessionRestartResponse =
        this.request(
            "POST",
            url("api", "sessions", sessionId, "restart").build(),
            request.toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `POST /api/maintenance/sessions/restart-all` — starts a run (202) and
     * answers the run to watch, not the work done. Owner only: anyone else gets
     * `403 namespace_forbidden`; a second run while one is going gets
     * `409 run_in_progress` with the running run's id (see
     * [sessionRestartRunInProgressId]).
     */
    suspend fun runSessionRestartAll(
        request: SessionRestartAllRequest = SessionRestartAllRequest(),
    ): SessionRestartRunStarted =
        this.request(
            "POST",
            url("api", "maintenance", "sessions", "restart-all").build(),
            request.toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `POST /api/maintenance/sessions/restart-all` with `dryRun: true` — the
     * hub's own plan for this ask (200) and nothing started: how many sessions a
     * run would restart of the ones it looked at, how many it leaves alone and
     * why, and the stale background-job records it would leave behind (web
     * `previewSessionRestartAll`).
     *
     * The count of online sessions a page happens to hold is not this number:
     * the two differ by every session a restart would not touch (2026-12-11
     * audit, R-14/C5).
     */
    suspend fun previewSessionRestartAll(
        request: SessionRestartAllRequest = SessionRestartAllRequest(),
    ): SessionRestartPlanCounts =
        this.request<SessionRestartDryRun>(
            "POST",
            url("api", "maintenance", "sessions", "restart-all").build(),
            SessionRestartAllRequest(
                machineIds = request.machineIds,
                sessionIds = request.sessionIds,
                includeBusy = request.includeBusy,
                dryRun = true,
            ).toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        ).countsWithMeters()

    /**
     * `POST /api/sessions/:id/jobs/:jobKey/clear-stale` for a record the
     * restart plan named (web `clearStaleSessionJob`): the key in the path and
     * the generation, start and heartbeat in the body, all four of which the hub
     * compares with the row it holds. `409 job_changed` when the record moved —
     * a key reused by a newer run, or a heartbeat that went on — which is the
     * hub saying what it has, not the click failing.
     */
    suspend fun clearRestartStaleJob(sessionId: String, meter: SessionRestartStaleJob) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "jobs", meter.jobKey, "clear-stale").build(),
            ClearStaleSessionJobRequest(
                runId = meter.runId,
                startedAt = meter.startedAt,
                heartbeatAt = meter.heartbeatAt,
            ).toJsonBody(),
        )
    }

    /**
     * `GET /api/maintenance/sessions/restart-all` — the run of the moment in
     * this namespace, or null. A page opens with it: a run another page left
     * going is one this page keeps watching rather than a second confirm.
     */
    suspend fun getCurrentSessionRestartRun(): SessionRestartRun? =
        request<SessionRestartCurrentRun>("GET", url("api", "maintenance", "sessions", "restart-all").build()).current

    /** `GET /api/maintenance/sessions/restart-all/:runId` — one run, running or finished; 404 once the hub drops it. */
    suspend fun getSessionRestartRun(runId: String): SessionRestartRun =
        request("GET", url("api", "maintenance", "sessions", "restart-all", runId).build())

    /**
     * `POST /api/maintenance/sessions/restart-all/:runId/cancel` — stops a run
     * from starting anything more. What is in flight is not interrupted (it is
     * ending a process, and half of that is worse than none), which is why the
     * answer says `cancelling`.
     */
    suspend fun cancelSessionRestartRun(runId: String): SessionRestartCancelResponse =
        request(
            "POST",
            url("api", "maintenance", "sessions", "restart-all", runId, "cancel").build(),
            EMPTY_JSON,
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `POST /api/sessions/:id/resume`. The returned `sessionId` may differ
     * from [sessionId] (superseding spawn) — migrate drafts and navigation.
     */
    override suspend fun resumeSession(sessionId: String, permissionMode: String?): ResumeSessionResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "resume").build(),
            ResumeSessionRequest(permissionMode).toJsonBody(),
        )

    /** `GET /api/sessions/:id/cursor-chat-store` — Cursor reopen-gate probe (see [ChatSessionApi]). */
    override suspend fun getCursorChatStoreStatus(sessionId: String): CursorChatStoreStatus =
        request("GET", url("api", "sessions", sessionId, "cursor-chat-store").build())

    /** `POST /api/sessions/:id/reopen` — same superseding-id caveat as resume; 422 when metadata is incomplete. */
    suspend fun reopenSession(sessionId: String): ReopenSessionResponse =
        request("POST", url("api", "sessions", sessionId, "reopen").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/fork-preview` — returns preview rows + boundary token. */
    override suspend fun forkPreview(
        sessionId: String,
        intent: String,
        messageLocalId: String?,
    ): ForkPreviewResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "fork-preview").build(),
            ForkPreviewRequest(intent = intent, messageLocalId = messageLocalId).toJsonBody(),
        )

    /**
     * `POST /api/sessions/:id/fork`. `messageLocalId == null` omits the field
     * (fork the current head — web parity: `messageLocalId ? {messageLocalId} : {}`;
     * [HapiJson] `explicitNulls = false` already elides nulls).
     */
    override suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String?,
        latestCompleted: Boolean?,
        boundary: ForkBoundary?,
    ): ForkConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "fork").build(),
            ForkConversationRequest(
                messageLocalId = messageLocalId,
                latestCompleted = latestCompleted?.takeIf { it },
                boundary = boundary,
            ).toJsonBody(),
        )

    override suspend fun branchConversation(
        sessionId: String,
        request: BranchConversationRequest,
    ): BranchConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "branch").build(),
            request.toJsonBody(),
            tier = CallTimeoutTier.ARCHIVE,
        )

    /** `POST /api/sessions/:id/rewind` — truncates at the invoked boundary. */
    override suspend fun rewindConversation(
        sessionId: String,
        messageLocalId: String,
        boundary: ForkBoundary?,
    ): RewindConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "rewind").build(),
            RewindConversationRequest(messageLocalId = messageLocalId, boundary = boundary).toJsonBody(),
        )

    /** `POST /api/sessions/:id/archive` — 409 for a plain inactive session. */
    suspend fun archiveSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "archive").build(), EMPTY_JSON, tier = CallTimeoutTier.ARCHIVE)
    }

    /** `DELETE /api/sessions/:id` — 409 while active (archive first) or a running attached job outlives the session. */
    suspend fun deleteSession(sessionId: String) {
        request<Unit>("DELETE", url("api", "sessions", sessionId).build())
    }

    /*
     * Session-attached long-running jobs (tiann/hapi#1404). The row's
     * `attachedJob` is only the primary running one; the delete flow lists
     * the whole set so it can drop the records that are *stale* before
     * `deleteSession`. A meter whose supervisor still reports belongs to the
     * hub: `DELETE .../jobs/:key` refuses it with 409 `attached_job_running`
     * unless the caller names the record it is erasing.
     */

    /**
     * `GET /api/sessions/:id/jobs` — every job of the session plus the row's primary.
     *
     * The answer carries the hub's `primaryState` (the liveness verdict this client
     * must not recompute) and its `serverTime`, which is a clock sample exactly as
     * `GET /api/sessions`' is (web `ApiClient.listSessionJobs`'s `primaryState`): the
     * reservation is taken before the request so an answer that took a while is still
     * placed correctly, and a phone whose wall clock is off ages these rows against the
     * hub's clock, not its own.
     */
    suspend fun listSessionJobs(sessionId: String): SessionJobsResponse {
        val reservation = hubClock?.beginSample()
        val response: SessionJobsResponse =
            request("GET", url("api", "sessions", sessionId, "jobs").build())
        val serverTime = response.serverTime
        if (serverTime != null && reservation != null) hubClock.observe(serverTime, reservation)
        return response
    }

    /**
     * `DELETE /api/sessions/:id/jobs/:jobKey` — `{ok:true}`; 404 when the job
     * already reached its terminal state. [expectedRunId] fences the erase to
     * one generation of the key (`409` when another run reused it); 409
     * `attached_job_running` when the meter is still reporting (web
     * `deleteSessionJob`, whose `expectedRunId` is the same query parameter).
     */
    suspend fun deleteSessionJob(sessionId: String, jobKey: String, expectedRunId: String? = null) {
        val target = url("api", "sessions", sessionId, "jobs", jobKey)
        expectedRunId?.let { target.addQueryParameter("expectedRunId", it) }
        request<Unit>("DELETE", target.build())
    }

    /**
     * `POST /api/sessions/:id/jobs/:jobKey/clear-stale` (web
     * `clearStaleSessionJob`): removes the record of a job the hub said is a
     * leftover — `GET /sessions/:id/jobs`'s `primaryState: "stale"`, or a meter
     * the restart plan named — echoing the generation and heartbeat of the exact
     * job the operator confirmed. The hub answers 409 `job_changed` when the
     * record moved under the confirmation, and an older hub without the route
     * never sees this as an unconditional clear. A session delete's 409 names a
     * *live* meter instead, which is not this: nothing is cleared on that path
     * (2026-12-11 audit, B). The process itself is not stopped; the row's meter
     * goes via the SSE `attachedJob` patch the hub emits.
     */
    suspend fun clearStaleSessionJob(sessionId: String, job: AttachedJob) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "jobs", job.key, "clear-stale").build(),
            ClearStaleSessionJobRequest(runId = job.runId, startedAt = job.startedAt, heartbeatAt = job.heartbeatAt).toJsonBody(),
        )
    }

    /**
     * `PATCH /api/sessions/:id` — the rename dialog's save (web
     * `renameSession(name, titleLocked)`, `RenameSessionRequestSchema`): a
     * string [name] sets the custom name (1–255 chars); `null` clears it back
     * to the conversation's own title — sent as an explicit JSON `null`,
     * which [HapiJson] would elide from a DTO, and the hub answers by dropping
     * the name and its lock. [titleLocked] goes as given: the padlock's state
     * with a name, `false` with a clear; `null` leaves the lock alone.
     */
    suspend fun renameSession(sessionId: String, name: String?, titleLocked: Boolean? = null) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId).build(),
            jsonBody(
                buildJsonObject {
                    put("name", name?.let(::JsonPrimitive) ?: JsonNull)
                    titleLocked?.let { put("titleLocked", it) }
                },
            ),
        )
    }

    /** `PATCH /api/sessions/:id {titleLocked}` — the padlock alone, the name left as it is (web `onRename(undefined, titleLocked)`). */
    suspend fun setSessionTitleLock(sessionId: String, titleLocked: Boolean) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId).build(),
            buildJsonObject { put("titleLocked", titleLocked) }.let(::jsonBody),
        )
    }

    /** `PATCH /api/sessions/:id {translateInput}` — hub-owned per-session input translation. */
    override suspend fun setSessionTranslateInput(sessionId: String, enabled: Boolean) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId).build(),
            SetSessionTranslateInputRequest(enabled).toJsonBody(),
        )
    }

    suspend fun setCursorAutoRetry(enabled: Boolean): HubSettingsResponse =
        request("PUT", url("api", "hub-settings").build(), mapOf("autoBridgeTransientModelErrors" to enabled).toJsonBody())

    /** `GET /api/features`. */
    override suspend fun getFeatures(): FeaturesResponse =
        request("GET", url("api", "features").build())

    /** `PATCH /api/features` (web `patchFeatures`): the GitHub PR awareness, on or off; the hub answers with its features. */
    suspend fun patchFeatures(request: UpdateFeaturesRequest): FeaturesResponse =
        request("PATCH", url("api", "features").build(), request.toJsonBody())

    /** `GET /api/hub-settings` as every namespace may read it (the few fields the chat branches on). */
    override suspend fun getPublicHubSettings(): HubSettingsResponse =
        request("GET", url("api", "hub-settings").build())

    /** `PATCH /api/sessions/:id/summary` (1–255 chars), with the padlock's state when the dialog sent one. */
    suspend fun updateSessionSummary(sessionId: String, text: String, titleLocked: Boolean? = null) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId, "summary").build(),
            UpdateSessionSummaryRequest(text, titleLocked).toJsonBody(),
        )
    }

    /** `POST /api/sessions/:id/title-suggestion` — hub capability `titleSuggestion`. */
    suspend fun suggestSessionTitle(sessionId: String): SessionTitleSuggestionResponse =
        request("POST", url("api", "sessions", sessionId, "title-suggestion").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/external-refs/upsert` (`upsertSessionExternalRef`). */
    suspend fun upsertSessionExternalRef(sessionId: String, ref: GithubPrExternalRef): ExternalRefsResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "external-refs", "upsert").build(),
            UpsertExternalRefRequest(ref).toJsonBody(),
        )

    /** `POST /api/sessions/:id/external-refs/remove-primary` (`removePrimarySessionExternalRef`). */
    suspend fun removePrimarySessionExternalRef(sessionId: String): ExternalRefsResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "external-refs", "remove-primary").build(),
            EMPTY_JSON,
        )

    // --------------------------------------------------------- hub settings --

    /** `GET /api/hub-settings` — readable by every authenticated namespace. */
    override suspend fun getHubSettings(): HubSettings =
        request("GET", url("api", "hub-settings").build())

    /** `PUT /api/hub-settings` — owner-only patch; at least one field. */
    suspend fun updateHubSettings(settings: UpdateHubSettingsRequest): HubSettings =
        request("PUT", url("api", "hub-settings").build(), settings.toJsonBody())

    /** `PUT /api/sessions/:id/pin` — mode `'none' | 'project' | 'global'`. */
    suspend fun setSessionPinMode(sessionId: String, mode: String) {
        request<Unit>("PUT", url("api", "sessions", sessionId, "pin").build(), SetSessionPinRequest(mode).toJsonBody())
    }

    // --------------------------------------------------------- permissions --

    /**
     * `POST /api/sessions/:id/permissions/:requestId/approve`. 404 when the
     * request is no longer pending; 409 `session_inactive` on an inactive
     * session (offer Reopen).
     */
    override suspend fun approvePermission(
        sessionId: String,
        requestId: String,
        options: ApprovePermissionRequest,
    ) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "permissions", requestId, "approve").build(),
            options.toJsonBody(),
        )
    }

    /** `POST /api/sessions/:id/permissions/:requestId/deny`. */
    override suspend fun denyPermission(sessionId: String, requestId: String, decision: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "permissions", requestId, "deny").build(),
            DenyPermissionRequest(decision).toJsonBody(),
        )
    }

    // ------------------------------------------- session config (per flavor) --
    // All respond `{ok: true}`; wrong flavor → 400, apply-failure → 409.
    // Clearing endpoints need an explicit JSON `null`, which HapiJson's
    // `explicitNulls = false` would drop from a DTO — hence raw JsonObjects.

    /** `POST /api/sessions/:id/permission-mode` — allowed set per flavor (`modes.ts`). */
    override suspend fun setPermissionMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "permission-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /**
     * `POST /api/sessions/:id/model` — string id, or null to clear back to the agent default.
     * Waits on the model switch budget ([HapiCallTimeouts.modelSwitchMs]), not the write one.
     */
    override suspend fun setModel(sessionId: String, model: String?) {
        setModelElement(sessionId, model?.let(::JsonPrimitive) ?: JsonNull)
    }

    /**
     * `POST /api/sessions/:id/model` — the pick with the effort sent in the
     * same request (web `setModel(model, { effort })`): agy's level is part
     * of its model pick, so the session never runs the new model with an
     * effort it does not offer. [effort] null clears it. Same budget.
     */
    override suspend fun setModelAndEffort(sessionId: String, model: String?, effort: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model").build(),
            jsonBody(
                buildJsonObject {
                    put("model", model?.let(::JsonPrimitive) ?: JsonNull)
                    put("effort", effort?.let(::JsonPrimitive) ?: JsonNull)
                }
            ),
            tier = CallTimeoutTier.MODEL_SWITCH,
        )
    }

    /** `POST /api/sessions/:id/model` — `{provider, modelId}` variant (pi), on the same budget. */
    suspend fun setModel(sessionId: String, provider: String, modelId: String) {
        setModelElement(
            sessionId,
            buildJsonObject {
                put("provider", provider)
                put("modelId", modelId)
            },
        )
    }

    /** [SessionConfigModesApi.setPiModel]: the session's sheet posts it through the same request. */
    override suspend fun setPiModel(sessionId: String, provider: String, modelId: String) =
        setModel(sessionId, provider, modelId)

    private suspend fun setModelElement(sessionId: String, model: JsonElement) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model").build(),
            jsonBody(buildJsonObject { put("model", model) }),
            tier = CallTimeoutTier.MODEL_SWITCH,
        )
    }

    /**
     * `POST /api/sessions/:id/model-reasoning-effort` (codex, opencode) — null clears.
     * Not a model pick: the hub passes it to the process without the capability wait,
     * so it stays on the write budget.
     */
    override suspend fun setModelReasoningEffort(sessionId: String, modelReasoningEffort: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model-reasoning-effort").build(),
            jsonBody(
                buildJsonObject {
                    put("modelReasoningEffort", modelReasoningEffort?.let(::JsonPrimitive) ?: JsonNull)
                }
            ),
        )
    }

    /** `POST /api/sessions/:id/effort` (claude, grok, pi) — null clears. */
    override suspend fun setEffort(sessionId: String, effort: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "effort").build(),
            jsonBody(buildJsonObject { put("effort", effort?.let(::JsonPrimitive) ?: JsonNull) }),
        )
    }

    /** `POST /api/sessions/:id/service-tier` (codex) — `'fast' | 'standard'` (standard = explicit off), null clears. */
    override suspend fun setServiceTier(sessionId: String, serviceTier: String?) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "service-tier").build(),
            jsonBody(
                buildJsonObject {
                    put("serviceTier", serviceTier?.let(::JsonPrimitive) ?: JsonNull)
                }
            ),
        )
    }

    /** `POST /api/sessions/:id/collaboration-mode` (codex) — `'default' | 'plan'`. */
    override suspend fun setCollaborationMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "collaboration-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /** `POST /api/sessions/:id/copilot-agent-mode` (copilot). */
    override suspend fun setCopilotAgentMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "copilot-agent-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /**
     * `GET /api/sessions/:id/codex-models` — active codex session's model
     * catalog (RPC-wrapped: check `success`; 400 on other flavors).
     */
    override suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse =
        request("GET", url("api", "sessions", sessionId, "codex-models").build())

    /**
     * `GET /api/sessions/:id/opencode-reasoning-effort-options` — dynamic
     * efforts of the active opencode model (empty list ⇒ hide the section).
     */
    override suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): OpencodeReasoningEffortResponse =
        request("GET", url("api", "sessions", sessionId, "opencode-reasoning-effort-options").build())

    /**
     * `GET /api/sessions/:id/grok-reasoning-effort-options` — dynamic efforts
     * of the active grok model (static fallback list when empty).
     */
    override suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        request("GET", url("api", "sessions", sessionId, "grok-reasoning-effort-options").build())

    /** `GET /api/sessions/:id/pi-models` — the active Pi session's model catalog. */
    override suspend fun getSessionPiModels(sessionId: String): PiModelsResponse =
        request("GET", url("api", "sessions", sessionId, "pi-models").build())

    /**
     * `GET /api/sessions/:id/dsh-models` — the active DSH session's model
     * catalog (RPC-wrapped). Ids are opaque ACP config-option values
     * (`["provider","model"]` tuples flattened server-side) that must be sent
     * back verbatim when switching.
     */
    override suspend fun getSessionDshModels(sessionId: String): DshModelsResponse =
        request("GET", url("api", "sessions", sessionId, "dsh-models").build())

    /**
     * `GET /api/sessions/:id/hermes-models` — the active Hermes session's
     * model catalog (RPC-wrapped). Ids are opaque `provider:model` picker
     * values that must be sent back verbatim when switching.
     */
    override suspend fun getSessionHermesModels(sessionId: String): HermesModelsResponse =
        request("GET", url("api", "sessions", sessionId, "hermes-models").build())

    /**
     * `GET /api/sessions/:id/zcode-models` — the active ZCode session's
     * model catalog (RPC-wrapped, session-scoped like hermes). Ids are
     * opaque `providerId\modelId` config-option values that must be sent
     * back verbatim when switching.
     */
    override suspend fun getSessionZcodeModels(sessionId: String): ZcodeModelsResponse =
        request("GET", url("api", "sessions", sessionId, "zcode-models").build())

    /** `GET /api/sessions/:id/cursor-models` — ACP wires + CLI skus of the active cursor session. */
    override suspend fun getSessionCursorModels(sessionId: String): CursorModelsResponse =
        request("GET", url("api", "sessions", sessionId, "cursor-models").build())

    // -------------------------------------------------- copilot & kimi (session) --
    // The running session's own catalogs (web `useCopilotModels`,
    // `useKimiModelsForSession`, `useCopilotReasoningEffortOptions`,
    // `useKimiReasoningEffortOptions`), as the conversation's settings sheet
    // asks for them. Not the create form's machine-level, cwd-scoped probes
    // ([getMachineCopilotModels], [getMachineKimiModels]), which stay their own.

    /**
     * `GET /api/sessions/:id/copilot-models` — RPC-wrapped: check `success`.
     * 400 on another flavor; 409 `session_inactive` once the session stops.
     */
    override suspend fun getSessionCopilotModels(sessionId: String): CopilotModelsResponse =
        request("GET", url("api", "sessions", sessionId, "copilot-models").build())

    /**
     * `GET /api/sessions/:id/kimi-models` — the session discovers its models
     * over its own connection (web: `kimi provider list --json`), so this
     * works without a background runner. RPC-wrapped.
     */
    override suspend fun getSessionKimiModels(sessionId: String): KimiModelsResponse =
        request("GET", url("api", "sessions", sessionId, "kimi-models").build())

    /**
     * `GET /api/sessions/:id/copilot-reasoning-effort-options` — the effort
     * levels Copilot's ACP `thought_level` option offers for the active
     * model (the `GrokReasoningEffortResponse` shape). The CLI answers
     * `success: false` until a switch has been applied, so a false is "none
     * yet", not a failure to report.
     */
    override suspend fun getSessionCopilotReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        request("GET", url("api", "sessions", sessionId, "copilot-reasoning-effort-options").build())

    /** `GET /api/sessions/:id/kimi-reasoning-effort-options` — Kimi's `thought_level` for the active model, same shape and contract. */
    override suspend fun getSessionKimiReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        request("GET", url("api", "sessions", sessionId, "kimi-reasoning-effort-options").build())

    // --------------------------------------------------------- model error --
    // Web `acknowledgeModelError` / `bridgeModelError` (`api/client.ts`); the
    // banner's two ways out (`components/ModelErrorBanner.tsx`).

    /** `POST /api/sessions/:id/model-error/acknowledge` `{eventId}` — `{ok: true}`; 409/500 `{error}` when the record moved under it. */
    override suspend fun acknowledgeModelError(sessionId: String, eventId: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model-error", "acknowledge").build(),
            jsonBody(buildJsonObject { put("eventId", eventId) }),
        )
    }

    /**
     * `POST /api/sessions/:id/model-error/bridge` `{eventId}` — `{ok, reason?}`:
     * the CLI took the bridge, or (409) says in `reason` why it would not —
     * that one is the hub's answer, not a failure (web returns it as such).
     * Any other refusal is an [ApiError]: 409 `{error}` (not a Cursor
     * session, not active, not transient…), 400, 500. So is a 2xx that is
     * not the `{ok}` envelope: an auth gateway's page at 200 never reached
     * the hub, and reporting `ok` of it would leave "Bridging…" latched for
     * ever (web throws the same way).
     */
    override suspend fun bridgeModelError(sessionId: String, eventId: String): ModelErrorBridgeResponse {
        val answer: StatusText = executeRawWith(
            "POST",
            url("api", "sessions", sessionId, "model-error", "bridge").build(),
            jsonBody(buildJsonObject { put("eventId", eventId) }),
            client,
            CallTimeoutTier.DEFAULT,
            cancellableBodyRead = false,
        ) { response -> StatusText(response.code, response.body?.string().orEmpty()) }
        val envelope = ModelErrorBridgeResponse.parse(answer.text)
        return when {
            answer.code == 409 && envelope != null -> envelope
            answer.code !in 200..299 -> throw ApiError.from(answer.code, answer.text)
            envelope != null -> envelope
            else -> throw ApiError(answer.code, answer.text, message = "HTTP ${answer.code}: unexpected bridge response")
        }
    }

    // ------------------------------------------------- commands & skills --

    /** `GET /api/sessions/:id/slash-commands` (RPC-wrapped: check `success`). */
    override suspend fun getSlashCommands(sessionId: String): SlashCommandsResponse =
        request("GET", url("api", "sessions", sessionId, "slash-commands").build())

    /** `GET /api/sessions/:id/skills` (RPC-wrapped: check `success`). */
    override suspend fun getSkills(sessionId: String): SkillsResponse =
        request("GET", url("api", "sessions", sessionId, "skills").build())

    // ------------------------------------------------------------ machines --

    /** `GET /api/machines` — online machines in the caller's namespace. */
    suspend fun getMachines(): MachinesResponse =
        request("GET", url("api", "machines").build())

    /** `PATCH /api/machines/:id` — empty [displayName] clears back to the hostname. */
    suspend fun renameMachine(machineId: String, displayName: String) {
        request<Unit>(
            "PATCH",
            url("api", "machines", machineId).build(),
            RenameMachineRequest(displayName).toJsonBody(),
        )
    }

    /**
     * `POST /api/machines/:id/restart-runner` — the skew banner's manual
     * exit: the hub stops a supervised runner so its supervisor relaunches it
     * with the newer on-disk CLI. Fails (HTTP error) when the runner is not
     * supervised or not newer-on-disk.
     */
    suspend fun restartMachineRunner(machineId: String): RestartRunnerResponse =
        request("POST", url("api", "machines", machineId, "restart-runner").build(), EMPTY_JSON)

    /**
     * `POST /api/machines/:id/spawn`. The response discriminates on `type`,
     * not HTTP status — a failed spawn is still HTTP 200 with `type: 'error'`.
     */
    suspend fun spawnSession(machineId: String, spawn: SpawnSessionRequest): SpawnResponse =
        request("POST", url("api", "machines", machineId, "spawn").build(), spawn.toJsonBody())

    /** Installed/static-configured Agents reported by the selected runner. */
    suspend fun getMachineAgentAvailability(machineId: String): AgentAvailabilityResponse =
        request("GET", url("api", "machines", machineId, "agent-availability").build())

    // ------------------------------------------------------------------ bots --

    override suspend fun listBots(): BotListResponse =
        request("GET", url("api", "bots").build())

    override suspend fun createBot(request: CreateBotRequest): BotResponse =
        request("POST", url("api", "bots").build(), request.toJsonBody())

    override suspend fun getBot(botId: String): BotResponse =
        request("GET", url("api", "bots", botId).build())

    override suspend fun updateBot(botId: String, request: UpdateBotRequest): BotResponse =
        request("PATCH", url("api", "bots", botId).build(), request.toJsonBody())

    override suspend fun archiveBot(botId: String): BotDeletedResponse =
        request("DELETE", url("api", "bots", botId).build())

    override suspend fun listBotItems(botId: String): BotItemListResponse =
        request("GET", url("api", "bots", botId, "items").build())

    override suspend fun createBotItem(botId: String, request: CreateBotItemRequest) {
        request<Unit>("POST", url("api", "bots", botId, "items").build(), request.toJsonBody())
    }

    override suspend fun updateBotItem(botId: String, itemId: String, request: UpdateBotItemRequest) {
        request<Unit>("PATCH", url("api", "bots", botId, "items", itemId).build(), request.toJsonObject().toJsonBody())
    }

    override suspend fun commentBotItem(botId: String, itemId: String, request: BotItemCommentRequest) {
        request<Unit>("POST", url("api", "bots", botId, "items", itemId, "comments").build(), request.toJsonBody())
    }

    override suspend fun listBotItemEvents(botId: String, itemId: String): BotItemEventsResponse =
        request("GET", url("api", "bots", botId, "items", itemId, "events").build())

    override suspend fun getBotNeedsYou(botId: String): NeedsYouResponse =
        request("GET", url("api", "bots", botId, "needs-you").build())

    override suspend fun listBotWorkers(botId: String): BotWorkersResponse =
        request("GET", url("api", "bots", botId, "workers").build())

    // ------------------------------------------------------------ model catalog

    /** Owner-only legacy agent model-config status used by the Machines badges. */
    suspend fun getAgentModelConfig(): AgentModelConfigStatusResponse =
        request("GET", url("api", "agent-model-config").build())

    override suspend fun getModelCatalog(): ModelCatalogStatusResponse =
        request("GET", url("api", "model-catalog").build())

    override suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse =
        request("GET", url("api", "model-catalog", "calls").addQueryParameter("machineId", machineId).build())

    override suspend fun updateModelCatalogSource(
        sourceId: String,
        request: UpdateModelCatalogSourceRequest,
    ): ModelCatalogStatusResponse =
        request("PATCH", url("api", "model-catalog", "sources", sourceId).build(), request.toJsonObject().toJsonBody())

    override suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest): ModelCatalogStatusResponse =
        request("POST", url("api", "model-catalog", "models").build(), request.toJsonBody())

    override suspend fun updateModelCatalogModel(
        modelId: String,
        request: UpdateModelCatalogModelRequest,
    ): ModelCatalogStatusResponse =
        request("PATCH", url("api", "model-catalog", "models", modelId).build(), request.toJsonObject().toJsonBody())

    override suspend fun setModelCatalogModelsShown(
        request: SetModelCatalogModelsShownRequest,
    ): ModelCatalogStatusResponse =
        request("POST", url("api", "model-catalog", "models", "shown").build(), request.toJsonBody())

    override suspend fun discoverModelCatalogSource(sourceId: String): ModelCatalogStatusResponse =
        request("POST", url("api", "model-catalog", "sources", sourceId, "discover").build(), "{}".toJsonBody())

    override suspend fun recollectModelCatalog(): ModelCatalogStatusResponse =
        request(
            "POST",
            url("api", "model-catalog", "collect").build(),
            "{}".toJsonBody(),
            tier = CallTimeoutTier.CATALOG_COLLECT,
        )

    override suspend fun recollectModelCatalogMachine(machineId: String): ModelCatalogStatusResponse =
        request("POST", url("api", "model-catalog", "machines", machineId, "collect").build(), "{}".toJsonBody())

    override suspend fun probeModelCatalogMachine(machineId: String): ModelCatalogStatusResponse =
        request("POST", url("api", "model-catalog", "machines", machineId, "probe").build(), "{}".toJsonBody())

    override suspend fun deleteModelCatalogSource(sourceId: String): ModelCatalogStatusResponse =
        request("DELETE", url("api", "model-catalog", "sources", sourceId).build())

    override suspend fun deleteModelCatalogMachine(machineId: String): ModelCatalogStatusResponse =
        request("DELETE", url("api", "model-catalog", "machines", machineId).build())

    override suspend fun acknowledgeModelCatalogUnreadable(): ModelCatalogStatusResponse =
        request("POST", url("api", "model-catalog", "unreadable", "acknowledge").build(), "{}".toJsonBody())

    override suspend fun deleteModelCatalogModel(modelId: String): ModelCatalogStatusResponse =
        request("DELETE", url("api", "model-catalog", "models", modelId).build())

    override suspend fun deleteModelCatalog(): ModelCatalogStatusResponse =
        request("DELETE", url("api", "model-catalog").build())

    // ------------------------------------------------------------ voice

    override suspend fun getVoiceBackend(): VoiceBackendResponse =
        request("GET", url("api", "voice", "backend").build())

    override suspend fun getVoices(): VoicesResponse =
        request("GET", url("api", "voice", "voices").build())

    override suspend fun getTranscriptionCredentials(): TranscriptionCredentialStatus =
        request("GET", url("api", "voice", "transcription", "credentials").build())

    override suspend fun updateTranscriptionCredentials(
        update: TranscriptionCredentialsUpdate,
    ): TranscriptionCredentialStatus =
        request(
            "PUT",
            url("api", "voice", "transcription", "credentials").build(),
            update.toJsonObject().toJsonBody(),
        )

    override suspend fun postVoiceToken(agentId: String?): VoiceTokenResponse {
        val body = if (agentId != null) {
            kotlinx.serialization.json.buildJsonObject {
                put("agentId", kotlinx.serialization.json.JsonPrimitive(agentId))
            }
        } else {
            kotlinx.serialization.json.buildJsonObject {}
        }
        return request("POST", url("api", "voice", "token").build(), body.toJsonBody())
    }

    override suspend fun postQwenToken(): QwenTokenResponse =
        request("POST", url("api", "voice", "qwen-token").build(), "{}".toJsonBody())

    override suspend fun postGeminiToken(): GeminiTokenResponse =
        request("POST", url("api", "voice", "gemini-token").build(), "{}".toJsonBody())

    /** `POST /api/machines/:id/list-directory` (RPC-wrapped: check `success`). */
    suspend fun listMachineDirectory(
        machineId: String,
        path: String,
        includeHidden: Boolean = false,
    ): MachineListDirectoryResponse =
        request(
            "POST",
            url("api", "machines", machineId, "list-directory").build(),
            MachineListDirectoryRequest(path, includeHidden).toJsonBody(),
        )

    /** `POST /api/machines/:id/paths/exists` (≤ 1000 paths). */
    suspend fun checkMachinePathsExist(machineId: String, paths: List<String>): MachinePathsExistsResponse =
        request(
            "POST",
            url("api", "machines", machineId, "paths", "exists").build(),
            MachinePathsExistsRequest(paths).toJsonBody(),
        )

    /**
     * `GET /api/machines/:id/codex-models` — pre-spawn codex model catalog
     * (RPC-wrapped: check `success`). A runner without the machine RPC answers
     * 503 with code `rpc_target_missing` → [ApiError]; callers hide the picker
     * (web ref: `useCodexModels`). Added in B-M3d.
     */
    override suspend fun getMachineCodexModels(machineId: String): CodexModelsResponse =
        request("GET", url("api", "machines", machineId, "codex-models").build())

    /**
     * `GET /api/machines/:id/grok-models?cwd=` — directory-scoped Grok probe
     * (RPC-wrapped). Consumed for `autoPermissionModeSupported` (create-form
     * Auto gate, web ref: `useGrokModelsForCwd`); the cwd must exist.
     */
    suspend fun getMachineGrokModelsForCwd(machineId: String, cwd: String): GrokModelsResponse =
        request(
            "GET",
            url("api", "machines", machineId, "grok-models")
                .apply { addQueryParameter("cwd", cwd) }
                .build(),
        )

    // -------------------------------------------- flavor model catalogs --
    // Pre-spawn per-flavor model catalogs (web ref: `web/src/api/client.ts`,
    // `web/src/components/NewSession/index.tsx`). All RPC-wrapped — check
    // `success`; a runner without the machine RPC answers 503 `rpc_target_missing`
    // → [ApiError] and callers hide/fall back the picker.

    /** `GET /api/machines/:id/agy-models?refresh=true` — refresh skips the machine's catalog cache (Retry only). */
    override suspend fun getMachineAgyModels(machineId: String, refresh: Boolean): AgyModelsResponse {
        val target = url("api", "machines", machineId, "agy-models")
        if (refresh) target.addQueryParameter("refresh", "true")
        return request("GET", target.build())
    }

    /** `GET /api/machines/:id/pi-models`. */
    suspend fun getMachinePiModels(machineId: String): PiModelsResponse =
        request("GET", url("api", "machines", machineId, "pi-models").build())

    /**
     * `GET /api/machines/:id/claude-models` — the machine's Claude model
     * list (RPC-wrapped). From the hub's model catalog its rows are
     * `src_xxxxxxxx:` values, each with its gateway and whether this machine
     * can reach it (`catalogRevision` present).
     */
    override suspend fun getMachineClaudeModels(machineId: String): ClaudeModelsResponse =
        request("GET", url("api", "machines", machineId, "claude-models").build())

    /**
     * `GET /api/machines/:id/dsh-models` — pre-spawn DSH model catalog
     * (RPC-wrapped; spawns a probe agent briefly). Ids are opaque ACP
     * config-option values sent back verbatim at spawn.
     */
    suspend fun getMachineDshModels(machineId: String): DshModelsResponse =
        request("GET", url("api", "machines", machineId, "dsh-models").build())

    /** `GET /api/machines/:id/cursor-models` — also merged into the session cursor catalog. */
    override suspend fun getMachineCursorModels(machineId: String): CursorModelsResponse =
        request("GET", url("api", "machines", machineId, "cursor-models").build())

    /** `GET /api/machines/:id/opencode-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineOpencodeModels(machineId: String, cwd: String): OpencodeModelsResponse {
        val target = url("api", "machines", machineId, "opencode-models")
            .addQueryParameter("cwd", cwd)
        return request("GET", target.build())
    }

    /** `GET /api/machines/:id/opencode-model-variants?cwd=` — null [cwd] omits the query. */
    suspend fun getMachineOpencodeModelVariants(machineId: String, cwd: String? = null): OpencodeModelVariantsResponse {
        val target = url("api", "machines", machineId, "opencode-model-variants")
        cwd?.let { target.addQueryParameter("cwd", it) }
        return request("GET", target.build())
    }

    /** `GET /api/machines/:id/grok-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineGrokModels(machineId: String, cwd: String): GrokModelsResponse {
        val target = url("api", "machines", machineId, "grok-models")
            .addQueryParameter("cwd", cwd)
        return request("GET", target.build())
    }

    /** `GET /api/machines/:id/copilot-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineCopilotModels(machineId: String, cwd: String): CopilotModelsResponse {
        val target = url("api", "machines", machineId, "copilot-models")
            .addQueryParameter("cwd", cwd)
        return request("GET", target.build())
    }

    /** `GET /api/machines/:id/kimi-models?cwd=` — catalog is cwd-scoped. */
    suspend fun getMachineKimiModels(machineId: String, cwd: String): KimiModelsResponse {
        val target = url("api", "machines", machineId, "kimi-models")
            .addQueryParameter("cwd", cwd)
        return request("GET", target.build())
    }
    // ------------------------------------------------------ codex sync (A) --

    /**
     * `GET /api/codex/sessions?cwd=&machineId=` — local Codex sessions on the
     * target machine (`hub/src/web/routes/codexDesktop.ts`). Query params ride
     * along only when non-blank after trimming, and the **trimmed** value is
     * sent (web ref: `getCodexSessions` in `web/src/api/client.ts`). Soft
     * failures are HTTP 200 `{success:false, sessions:[]}` — decoding only;
     * policy lives in the caller. Added for A (codex session import).
     */
    suspend fun getCodexSessions(
        cwd: String? = null,
        machineId: String? = null,
    ): CodexLocalSessionsResponse {
        val target = url("api", "codex", "sessions").apply {
            cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("cwd", it) }
            machineId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("machineId", it) }
        }
        return request("GET", target.build())
    }

    /**
     * `POST /api/codex/sync-session` — import local Codex sessions into Hapi.
     * Failures are HTTP 200 with `success:false` (check the flag, not the
     * status); success carries `syncedCount` + `hapiSessionIds`. Added for A.
     */
    suspend fun syncCodexSession(sync: CodexDesktopSyncRequest): CodexDesktopScriptResponse =
        request("POST", url("api", "codex", "sync-session").build(), sync.toJsonBody())

    // ------------------------------------------- codex archive/status/dedupe (B) --

    /**
     * `POST /api/codex/archive-session` — archive (move away) one local Codex
     * transcript. `machineId` is omitted from the body when null (web ref:
     * `archiveCodexSession` sends `machineId: machineId ?? undefined`). A
     * failure is HTTP 200 `success:false` — check the flag. Added in slice B.
     */
    suspend fun archiveCodexSession(
        sessionId: String,
        machineId: String? = null,
    ): CodexArchiveSessionResponse =
        request(
            "POST",
            url("api", "codex", "archive-session").build(),
            CodexArchiveSessionRequest(sessionId, machineId).toJsonBody(),
            tier = CallTimeoutTier.ARCHIVE,
        )

    /**
     * `GET /api/codex/status` — codex client liveness probe (first step of the
     * restart affordance; `codexClientAvailable=false` ⇒ restart must not be
     * attempted). Added in slice B.
     */
    suspend fun getCodexDesktopStatus(): CodexDesktopStatusResponse =
        request("GET", url("api", "codex", "status").build())

    /**
     * `POST /api/codex/duplicate-sessions` — detect duplicate Hapi sessions
     * for exactly the batch carried in [payload] (detection scope == execution
     * scope; the web caller passes only `sessionIds`). Failures are HTTP 200
     * `success:false`. Added in slice B.
     */
    suspend fun getCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexDuplicateSessionsResponse =
        request("POST", url("api", "codex", "duplicate-sessions").build(), payload.toJsonBody())

    /**
     * `POST /api/codex/merge-duplicate-sessions` — execute the merge for the
     * same batch that was detected. Failures are HTTP 200 `success:false`.
     * Added in slice B.
     */
    suspend fun mergeCodexDuplicateSessions(payload: CodexDesktopSyncRequest): CodexMergeDuplicateSessionsResponse =
        request("POST", url("api", "codex", "merge-duplicate-sessions").build(), payload.toJsonBody())

    /**
     * `POST /api/codex/restart-desktop` — restart the codex desktop client
     * (no body; the hub route ignores it). Reuses the script envelope, so a
     * failure is HTTP 200 `success:false`. Only called after
     * [getCodexDesktopStatus] reports `codexClientAvailable`. Added in slice B.
     */
    suspend fun restartCodexDesktop(): CodexDesktopScriptResponse =
        request("POST", url("api", "codex", "restart-desktop").build(), EMPTY_JSON)


    // --------------------------------------------------------- pi import (C) --

    /**
     * `GET /api/pi/sessions?cwd=&machineId=` — local Pi sessions on the
     * target machine. Query params ride along only when non-blank after
     * trimming, and the **trimmed** value is sent (web ref: `getPiSessions`
     * in `web/src/api/client.ts`). Soft failures are HTTP 200
     * `{success:false, sessions:[]}` — unlike the codex twin, the web Pi
     * caller treats `success:false` as an error; decoding only, policy lives
     * in the caller. Added for C (pi session import).
     */
    suspend fun getPiSessions(
        cwd: String? = null,
        machineId: String? = null,
    ): PiLocalSessionsResponse {
        val target = url("api", "pi", "sessions").apply {
            cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("cwd", it) }
            machineId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("machineId", it) }
        }
        return request("GET", target.build())
    }

    /**
     * `POST /api/pi/import-sessions` — import local Pi sessions into Hapi
     * (web ref: `importPiSessions`). Failures are HTTP 200 with a top-level
     * `success:false` **or** per-item `results[i].error` — the import callers
     * score the batch from `results` (`hapiSessionId && !error`). Added for C.
     */
    suspend fun importPiSessions(payload: PiImportSessionsRequest): PiImportSessionsResponse =
        request("POST", url("api", "pi", "import-sessions").build(), payload.toJsonBody())

    // ------------------------------------------- local history import, any flavor --

    /**
     * `GET /api/<flavor>/sessions?cwd=&machineId=` — local sessions for Claude, Cursor, OpenCode, or DSH
     * (web `getClaudeSessions` / `getCursorSessions` / `getOpencodeSessions` / `getDshSessions`). Query params
     * ride along only when non-blank after trimming, and the trimmed value is sent.
     */
    suspend fun getLocalSessions(
        flavor: LocalImportFlavor,
        cwd: String? = null,
        machineId: String? = null,
    ): LocalSessionsResponse {
        val target = url("api", flavor.route, "sessions").apply {
            cwd?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("cwd", it) }
            machineId?.trim()?.takeIf { it.isNotEmpty() }?.let { addQueryParameter("machineId", it) }
        }
        return request("GET", target.build())
    }

    /**
     * `POST /api/<flavor>/import-sessions` — import local sessions into HAPI. Uses [LocalImportRequest.toJsonObject]
     * so explicit `null` launch fields survive serialization (the hub checks key presence to clear stale config
     * on re-import).
     */
    suspend fun importLocalSessions(
        flavor: LocalImportFlavor,
        payload: LocalImportRequest,
    ): LocalImportResponse =
        request("POST", url("api", flavor.route, "import-sessions").build(), jsonBody(payload.toJsonObject()))


    // --------------------------------------------------------- git & files --
    // RAW-stdout contract (`docs/api/client-contract/rest.md` "Git & files"):
    // the hub relays git output verbatim inside `GitCommandResponse.stdout`;
    // parsing happens client-side in `app.hapi.protocol.git`. All six are
    // RPC-wrapped — check `success` (HTTP 200 + `{success:false}` is normal).

    /** `GET /api/sessions/:id/git-status` — raw `git status --porcelain=v2 --branch` stdout. */
    suspend fun getGitStatus(sessionId: String): GitCommandResponse =
        request("GET", url("api", "sessions", sessionId, "git-status").build())

    /** `GET /api/sessions/:id/git-diff-numstat?staged=` — raw `git diff --numstat` stdout. */
    suspend fun getGitDiffNumstat(sessionId: String, staged: Boolean): GitCommandResponse {
        val target = url("api", "sessions", sessionId, "git-diff-numstat")
            .addQueryParameter("staged", staged.toString())
        return request("GET", target.build())
    }

    /** `GET /api/sessions/:id/git-diff-file?path=&staged=` — raw unified diff for one file. */
    suspend fun getGitDiffFile(sessionId: String, path: String, staged: Boolean? = null): GitCommandResponse {
        val target = url("api", "sessions", sessionId, "git-diff-file")
            .addQueryParameter("path", path)
            .apply { staged?.let { addQueryParameter("staged", it.toString()) } }
        return request("GET", target.build())
    }

    /**
     * `GET /api/sessions/:id/file?path=&maxBytes=` — `content` is base64; decode
     * before display.
     *
     * [maxBytes] is the hub's per-read ceiling (`boundedFileReadSchema`,
     * 1…10 MiB): the route hands it to `engine.readSessionFile(…, { maxBytes })`,
     * so an oversize file comes back as a failed read instead of a payload.
     * Omitted (null) keeps the unbounded read the rest of the app uses; the
     * HTML preview's asset reads pass their own 4 MiB cap (web
     * `MAX_ASSET_FILE_BYTES`).
     */
    suspend fun readSessionFile(
        sessionId: String,
        path: String,
        maxBytes: Long? = null,
    ): FileReadResponse {
        val target = url("api", "sessions", sessionId, "file")
            .addQueryParameter("path", path)
            .apply { maxBytes?.let { addQueryParameter("maxBytes", it.toString()) } }
        return request("GET", target.build())
    }

    /** `GET /api/sessions/:id/files?query=&limit=` — ripgrep-backed search (limit 1–500, default 200). */
    override suspend fun searchSessionFiles(sessionId: String, query: String, limit: Int?): FileSearchResponse {
        val target = url("api", "sessions", sessionId, "files").apply {
            if (query.isNotEmpty()) addQueryParameter("query", query)
            limit?.let { addQueryParameter("limit", it.toString()) }
        }
        return request("GET", target.build())
    }

    /** `GET /api/sessions/:id/directory?path=` — omitted path lists the session root. */
    suspend fun listSessionDirectory(sessionId: String, path: String? = null): ListDirectoryResponse {
        val target = url("api", "sessions", sessionId, "directory").apply {
            if (!path.isNullOrEmpty()) addQueryParameter("path", path)
        }
        return request("GET", target.build())
    }

    // ---------------------------------------------------------- visibility --

    /**
     * `POST /api/visibility` — report foreground/background for the SSE
     * subscription so the hub can suppress redundant push. 404 when the
     * subscription is gone (reconnect will mint a new id).
     */
    suspend fun setVisibility(subscriptionId: String, visibility: String) {
        request<Unit>(
            "POST",
            url("api", "visibility").build(),
            VisibilityRequest(subscriptionId, visibility).toJsonBody(),
            tier = CallTimeoutTier.VISIBILITY,
        )
    }

    // ------------------------------------------------------------- images --

    /**
     * `GET /api/sessions/:id/generated-images/:imageId` — raw bytes. Rides
     * [imageClient]'s disk cache: the image id is an immutable content
     * fingerprint doubling as the `ETag`, so revalidation is a 304 without the
     * CLI round-trip and repeat views are served from disk.
     */
    suspend fun getGeneratedImage(sessionId: String, imageId: String): GeneratedImage {
        val target = url("api", "sessions", sessionId, "generated-images", imageId).build()
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            GeneratedImage(
                bytes = response.body?.bytes() ?: ByteArray(0),
                mimeType = response.header("Content-Type"),
            )
        }
    }

    // ------------------------------------------------------------ uploads --

    /**
     * `POST /api/sessions/:id/upload` — JSON + base64 [contentBase64] (NOT
     * multipart), ≤ 50 MB decoded → 413. The returned `path` feeds the
     * `attachments` of send-message.
     */
    override suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): UploadFileResponse = uploadFile(sessionId, filename, contentBase64, mimeType, onProgress = null)

    override suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadFileResponse {
        val rawBody = UploadFileRequest(filename, contentBase64, mimeType).toJsonBody()
        val body = if (onProgress != null) {
            app.hapi.data.net.CountingRequestBody(rawBody, onProgress)
        } else {
            rawBody
        }
        return request(
            "POST",
            url("api", "sessions", sessionId, "upload").build(),
            body,
            tier = CallTimeoutTier.EXEMPT,
        )
    }

    /** `POST /api/sessions/:id/uploads` — initialize a chunked binary upload (`R3-13`). */
    suspend fun initChunkedUpload(
        sessionId: String,
        filename: String,
        size: Long,
        mimeType: String,
    ): InitChunkedUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "uploads").build(),
            InitChunkedUploadRequest(filename = filename, size = size, mimeType = mimeType).toJsonBody(),
        )

    /** `POST /api/sessions/:id/uploads/:uploadId/chunk?index=<n>` — upload one raw binary chunk (`R3-13`). */
    suspend fun uploadFileChunk(
        sessionId: String,
        uploadId: String,
        index: Int,
        bytes: ByteArray,
        offset: Int = 0,
        length: Int = bytes.size - offset,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)? = null,
    ): UploadChunkResponse {
        val rawBody = bytes.toRequestBody(OCTET_STREAM_MEDIA_TYPE, offset, length)
        val body = if (onProgress != null) {
            app.hapi.data.net.CountingRequestBody(rawBody, onProgress)
        } else {
            rawBody
        }
        val target = url("api", "sessions", sessionId, "uploads", uploadId, "chunk")
            .addQueryParameter("index", index.toString())
            .build()
        return request("POST", target, body, tier = CallTimeoutTier.EXEMPT)
    }

    /** `POST /api/sessions/:id/uploads/:uploadId/finalize` — commit a chunked upload (`R3-13`). */
    suspend fun finalizeChunkedUpload(sessionId: String, uploadId: String): UploadFileResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "uploads", uploadId, "finalize").build(),
            EMPTY_JSON,
            tier = CallTimeoutTier.EXEMPT,
        )

    /** `POST /api/sessions/:id/uploads/:uploadId/abort` — best-effort cleanup of a failed chunked upload (`R3-13`). */
    suspend fun abortChunkedUpload(sessionId: String, uploadId: String): AbortChunkedUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "uploads", uploadId, "abort").build(),
            EMPTY_JSON,
        )

    /**
     * Smart raw-byte upload (`R3-13`):
     * - Payloads `<= 2 MiB` fall back directly to single-shot base64 `POST /api/sessions/:id/upload`.
     * - Payloads `> 2 MiB` use the hub's chunked binary upload endpoints
     *   (`POST /uploads` -> `2 MiB` chunks with per-chunk exponential backoff retry
     *   -> `POST /uploads/:uploadId/finalize`), calling `/abort` best-effort on error.
     * - If an older hub or runner answers `404`/`405`/`501` or `rpc_target_missing`
     *   at init time and the payload fits within the legacy 50 MiB cap, seamlessly
     *   falls back to direct base64 `uploadFile`.
     */
    override suspend fun uploadFileBytes(
        sessionId: String,
        filename: String,
        bytes: ByteArray,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadFileResponse {
        if (bytes.size <= CHUNKED_UPLOAD_THRESHOLD_BYTES) {
            return uploadFile(
                sessionId = sessionId,
                filename = filename,
                contentBase64 = Base64.getEncoder().encodeToString(bytes),
                mimeType = mimeType,
                onProgress = onProgress,
            )
        }

        val initResponse = try {
            initChunkedUpload(sessionId, filename, bytes.size.toLong(), mimeType)
        } catch (error: ApiError) {
            if (shouldFallbackToDirectUpload(error, bytes.size)) {
                return uploadFile(
                    sessionId = sessionId,
                    filename = filename,
                    contentBase64 = Base64.getEncoder().encodeToString(bytes),
                    mimeType = mimeType,
                    onProgress = onProgress,
                )
            }
            throw error
        }

        val uploadId = initResponse.uploadId?.takeIf { it.isNotBlank() }
        if (!initResponse.success || uploadId == null) {
            if (initResponse.code == "rpc_target_missing" && bytes.size <= LEGACY_DIRECT_UPLOAD_MAX_BYTES) {
                return uploadFile(
                    sessionId = sessionId,
                    filename = filename,
                    contentBase64 = Base64.getEncoder().encodeToString(bytes),
                    mimeType = mimeType,
                    onProgress = onProgress,
                )
            }
            return UploadFileResponse(
                success = false,
                error = initResponse.error ?: "Failed to initialize chunked upload",
                code = initResponse.code,
            )
        }

        val chunkSize = (initResponse.chunkSize ?: DEFAULT_UPLOAD_CHUNK_BYTES)
            .coerceIn(1, DEFAULT_UPLOAD_CHUNK_BYTES)
        val totalBytes = bytes.size.toLong()

        try {
            var offset = 0
            var chunkIndex = 0
            while (offset < bytes.size) {
                val length = minOf(chunkSize, bytes.size - offset)
                val uploadedBeforeChunk = offset.toLong()
                val chunkResponse = uploadChunkWithRetry(
                    sessionId = sessionId,
                    uploadId = uploadId,
                    index = chunkIndex,
                    bytes = bytes,
                    offset = offset,
                    length = length,
                    onProgress = onProgress?.let { callback ->
                        { written, _ ->
                            callback((uploadedBeforeChunk + written).coerceAtMost(totalBytes), totalBytes)
                        }
                    },
                )
                if (!chunkResponse.success) {
                    withContext(NonCancellable) {
                        runCatching { abortChunkedUpload(sessionId, uploadId) }
                    }
                    return UploadFileResponse(
                        success = false,
                        error = chunkResponse.error ?: "Failed to upload chunk $chunkIndex",
                        code = chunkResponse.code,
                    )
                }
                offset += length
                chunkIndex += 1
            }

            val finalResponse = finalizeChunkedUpload(sessionId, uploadId)
            if (finalResponse.success) {
                onProgress?.invoke(totalBytes, totalBytes)
            }
            return finalResponse
        } catch (cancellation: CancellationException) {
            withContext(NonCancellable) {
                runCatching { abortChunkedUpload(sessionId, uploadId) }
            }
            throw cancellation
        } catch (error: Throwable) {
            withContext(NonCancellable) {
                runCatching { abortChunkedUpload(sessionId, uploadId) }
            }
            throw error
        }
    }

    private suspend fun uploadChunkWithRetry(
        sessionId: String,
        uploadId: String,
        index: Int,
        bytes: ByteArray,
        offset: Int,
        length: Int,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadChunkResponse {
        var attempt = 0
        while (true) {
            try {
                val response = uploadFileChunk(
                    sessionId = sessionId,
                    uploadId = uploadId,
                    index = index,
                    bytes = bytes,
                    offset = offset,
                    length = length,
                    onProgress = onProgress,
                )
                if (response.success || !isRetryableChunkCode(response.code) || attempt >= CHUNK_UPLOAD_MAX_RETRIES) {
                    return response
                }
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Throwable) {
                if (!isRetryableChunkError(error) || attempt >= CHUNK_UPLOAD_MAX_RETRIES) {
                    throw error
                }
            }
            val backoffMs = CHUNK_UPLOAD_RETRY_BASE_DELAY_MS * (1L shl attempt)
            uploadRetryDelayMs(backoffMs)
            attempt += 1
        }
    }

    private fun shouldFallbackToDirectUpload(error: ApiError, sizeBytes: Int): Boolean {
        if (sizeBytes > LEGACY_DIRECT_UPLOAD_MAX_BYTES) return false
        return error.status == 404 || error.status == 405 || error.status == 501 ||
            (error.status == 503 && error.code == "rpc_target_missing")
    }

    private fun isRetryableChunkError(error: Throwable): Boolean = when (error) {
        is RequestTimedOutException, is IOException -> true
        is ApiError -> error.status == 429 || error.status == 408 || error.status >= 500
        else -> false
    }

    private fun isRetryableChunkCode(code: String?): Boolean =
        code == "engine_unresponsive" || code == "rpc_timeout"

    /** `POST /api/sessions/:id/upload/delete`. */
    override suspend fun deleteUpload(sessionId: String, path: String): DeleteUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "upload", "delete").build(),
            DeleteUploadRequest(path).toJsonBody(),
        )

    // ---------------------------------------------------- usage & storage --
    // Owner-only dashboards: both 403 unless the JWT namespace is `default`
    // (`docs/api/client-contract/rest.md#usage--storage-owner-only`).

    /**
     * `GET /api/usage/summary?range=7d|30d|all&timeZone=<IANA>` — token-usage
     * dashboard aggregates. The hub validates [timeZone] (400 when invalid)
     * and buckets `daily` by that zone's calendar days.
     */
    suspend fun getUsageSummary(range: String = "7d", timeZone: String = "UTC"): UsageSummaryResponse {
        val target = url("api", "usage", "summary")
            .addQueryParameter("range", range)
            .addQueryParameter("timeZone", timeZone)
        return request("GET", target.build())
    }

    /** `GET /api/usage/quotas` — passive reads respect the hub's auto-refresh setting; only manual refresh forces a probe. */
    suspend fun getUsageQuotas(refresh: Boolean = false): UsageQuotasResponse {
        val target = url("api", "usage", "quotas")
        if (refresh) target.addQueryParameter("refresh", "1")
        return request("GET", target.build())
    }

    /**
     * `GET /api/machines/{id}/agent-quotas` — one machine's accounts (web
     * `getMachineAgentQuotas`). The hub asks that machine's runner for it,
     * which takes seconds: callers poll it rarely and keep what they had
     * when it fails. 409 `runner_upgrade_required` for a runner that cannot.
     */
    suspend fun getMachineAgentQuotas(machineId: String, refresh: Boolean = false): MachineAgentQuotasResponse {
        val target = url("api", "machines", machineId, "agent-quotas")
        if (refresh) target.addQueryParameter("refresh", "1")
        return request("GET", target.build())
    }

    /** `GET /api/storage/sqlite` — hub db/wal/shm file sizes. */
    suspend fun getSqliteStorageUsage(): SqliteStorageUsageResponse =
        request("GET", url("api", "storage", "sqlite").build())

    // --------------------------------------------------------- scratchlist --
    // Per-session operator notes (tiann/hapi#893, B-M4d). Mutations bump
    // `scratchlistUpdatedAt` in the session's SSE patch — a bare refetch
    // trigger for [getScratchlist]. Error codes:
    // `app.hapi.protocol.wire.ScratchlistErrorCodes`.

    /** `GET /api/sessions/:id/scratchlist` — all entries, `createdAt DESC`. */
    suspend fun getScratchlist(sessionId: String): ScratchlistEntriesResponse =
        request("GET", url("api", "sessions", sessionId, "scratchlist").build())

    /** `GET /api/sessions/scratchlist-status` — session ids that have scratchlist entries. */
    suspend fun getScratchlistSessionIds(): List<String> =
        request<ScratchlistSessionIdsResponse>(
            "GET",
            url("api", "sessions", "scratchlist-status").build(),
        ).sessionIds

    /**
     * `POST /api/sessions/:id/scratchlist` — 201 with the canonical row; 200
     * when [ScratchlistEntryCreateRequest.entryId] already exists (idempotent
     * retry); 409 `scratchlist_at_cap` at 200 entries.
     */
    suspend fun createScratchlistEntry(
        sessionId: String,
        body: ScratchlistEntryCreateRequest,
    ): ScratchlistEntryResponse =
        request("POST", url("api", "sessions", sessionId, "scratchlist").build(), body.toJsonBody())

    /** `PUT /api/sessions/:id/scratchlist/:entryId` — 404 when the entry is gone. */
    suspend fun updateScratchlistEntry(
        sessionId: String,
        entryId: String,
        body: ScratchlistEntryUpdateRequest,
    ): ScratchlistEntryResponse =
        request("PUT", url("api", "sessions", sessionId, "scratchlist", entryId).build(), body.toJsonBody())

    /** `DELETE /api/sessions/:id/scratchlist/:entryId` — 404 when already gone. */
    suspend fun deleteScratchlistEntry(sessionId: String, entryId: String) {
        request<Unit>("DELETE", url("api", "sessions", sessionId, "scratchlist", entryId).build())
    }

    /** `GET /api/sessions/:id/scratchlist/limits` — attachment size/count/byte budgets. */
    suspend fun getScratchlistLimits(sessionId: String): ScratchlistLimitsResponse =
        request("GET", url("api", "sessions", sessionId, "scratchlist", "limits").build())

    /**
     * `POST /api/sessions/:id/scratchlist/upload` — JSON + base64 (NOT
     * multipart), same body shape as the CLI upload. Over
     * `limits.maxBytesPerFile` → 413 `scratchlist_attachment_too_large`.
     */
    suspend fun uploadScratchlistAttachment(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): ScratchlistUploadResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "scratchlist", "upload").build(),
            UploadFileRequest(filename, contentBase64, mimeType).toJsonBody(),
            tier = CallTimeoutTier.EXEMPT,
        )

    /**
     * `GET /api/sessions/:id/scratchlist/attachments/:attachmentId` — raw
     * bytes. Rides [imageClient] (auth + disk cache) like generated images;
     * attachment content is immutable per id, so any cache hit is safe.
     */
    suspend fun getScratchlistAttachment(sessionId: String, attachmentId: String): ScratchlistAttachmentFile {
        val target = url("api", "sessions", sessionId, "scratchlist", "attachments", attachmentId).build()
        return imageClient.newCall(Request.Builder().url(target).build()).await().use { response ->
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, response.body?.string().orEmpty())
            }
            ScratchlistAttachmentFile(
                bytes = response.body?.bytes() ?: ByteArray(0),
                mimeType = response.header("Content-Type"),
            )
        }
    }

    /**
     * `DELETE /api/sessions/:id/scratchlist/attachments/:attachmentId` — 409
     * `scratchlist_attachment_in_use` while an entry still references it.
     */
    suspend fun deleteScratchlistAttachment(sessionId: String, attachmentId: String) {
        request<Unit>(
            "DELETE",
            url("api", "sessions", sessionId, "scratchlist", "attachments", attachmentId).build(),
        )
    }

    // ------------------------------------------------------------- devices --

    /** `POST /api/devices/register` (upsert) — FCM contract (`native-companion-contract.md`). */
    suspend fun registerDevice(token: String, deviceId: String, pushKey: String, platform: String = "phone") {
        request<Unit>(
            "POST",
            url("api", "devices", "register").build(),
            RegisterDeviceRequest(token = token, platform = platform, deviceId = deviceId, pushKey = pushKey).toJsonBody(),
        )
    }

    /** `DELETE /api/devices/register` — call on unpair while the JWT is still valid. */
    suspend fun unregisterDevice(token: String) {
        request<Unit>(
            "DELETE",
            url("api", "devices", "register").build(),
            UnregisterDeviceRequest(token).toJsonBody(),
        )
    }

    // --------------------------------------------------------------- voice --

    /**
     * `GET /api/voice/transcription/providers` — providers whose keys are
     * configured on the hub. Dictation (B-M3ce) picks the first entry
     * supporting `standard`; an empty list means "no transcription provider
     * configured on hub".
     */
    suspend fun getTranscriptionProviders(): TranscriptionProvidersResponse =
        request("GET", url("api", "voice", "transcription", "providers").build())

    /**
     * `POST /api/voice/transcription` — the one `multipart/form-data`
     * endpoint: `file` (≤ 25 MB audio), `provider`, `mode`, optional
     * `language` (BCP-47-ish). Dictation lands in M3e; the transport helper
     * lives here with the rest of the surface.
     */
    suspend fun transcribeVoice(
        audio: ByteArray,
        filename: String,
        mimeType: String,
        provider: String,
        mode: String = "standard",
        language: String? = null,
    ): TranscriptionResponse {
        val body = MultipartBody.Builder()
            .setType(MultipartBody.FORM)
            .addFormDataPart("file", filename, audio.toRequestBody(mimeType.toMediaType()))
            .addFormDataPart("provider", provider)
            .addFormDataPart("mode", mode)
            .apply { language?.let { addFormDataPart("language", it) } }
            .build()
        return request("POST", url("api", "voice", "transcription").build(), body, tier = CallTimeoutTier.EXEMPT)
    }

    /**
     * `POST /api/voice/transcription/realtime-token` — short-lived credential
     * for a streaming transcription websocket (deepgram on Android, slice C-③).
     */
    suspend fun fetchRealtimeTranscriptionToken(
        provider: String,
        language: String? = null,
    ): RealtimeTranscriptionTokenResponse =
        request(
            "POST",
            url("api", "voice", "transcription", "realtime-token").build(),
            RealtimeTranscriptionTokenRequest(provider, language).toJsonBody(),
        )

    companion object {
        private fun requireHttpsBaseUrl(raw: String): HttpUrl = HubUrls.normalize(raw)
            ?.toHttpUrl()
            ?: throw IllegalArgumentException("Invalid HTTPS hub URL: $raw")

        private val JSON_MEDIA_TYPE = "application/json".toMediaType()
        private val OCTET_STREAM_MEDIA_TYPE = "application/octet-stream".toMediaType()

        /** Payloads strictly above 2 MiB use chunked binary upload (`R3-13`). */
        const val CHUNKED_UPLOAD_THRESHOLD_BYTES: Int = 2 * 1024 * 1024

        /** Default and maximum binary chunk size (2 MiB, matching hub `UPLOAD_CHUNK_MAX_BYTES`). */
        const val DEFAULT_UPLOAD_CHUNK_BYTES: Int = 2 * 1024 * 1024

        /** Legacy single-shot base64 upload cap (50 MiB) for older-hub fallback. */
        const val LEGACY_DIRECT_UPLOAD_MAX_BYTES: Int = 50 * 1024 * 1024

        /** Max retry attempts per chunk after the initial attempt (3 retries = 4 total attempts). */
        const val CHUNK_UPLOAD_MAX_RETRIES: Int = 3

        /** Base exponential backoff delay for transient chunk upload failures. */
        const val CHUNK_UPLOAD_RETRY_BASE_DELAY_MS: Long = 250L

        /** Reusable `{}` body for POSTs whose zod schema is an empty object. */
        private val EMPTY_JSON: RequestBody = "{}".toRequestBody(JSON_MEDIA_TYPE)
    }
}

/**
 * Graded per-endpoint OkHttp `callTimeout` budgets for [HapiApi]:
 * - [messagesMs] (20 s): message page / context reads
 * - [writeMs] (30 s): regular write operations
 * - [modelSwitchMs] (40 s): model switches — see [MODEL_SWITCH_CALL_TIMEOUT_MS]
 * - [archiveMs] (120 s): session archive
 * - [visibilityMs] (5 s): visibility heartbeats
 * Large uploads and session exports are explicitly exempt (`callTimeout = 0`).
 */
internal data class HapiCallTimeouts(
    val messagesMs: Long = MESSAGES_CALL_TIMEOUT_MS,
    val writeMs: Long = WRITE_CALL_TIMEOUT_MS,
    val modelSwitchMs: Long = MODEL_SWITCH_CALL_TIMEOUT_MS,
    val archiveMs: Long = ARCHIVE_CALL_TIMEOUT_MS,
    val catalogCollectMs: Long = CATALOG_COLLECT_CALL_TIMEOUT_MS,
    val visibilityMs: Long = VISIBILITY_CALL_TIMEOUT_MS,
) {
    companion object {
        const val MESSAGES_CALL_TIMEOUT_MS: Long = 20_000L
        const val WRITE_CALL_TIMEOUT_MS: Long = 30_000L

        /**
         * The client's budget for `POST /api/sessions/:id/model`, which must
         * outlast the hub's slowest ordinary path for it. For a model of
         * another machine's gateway picked while the session's process has not
         * said what it can do yet, the hub first waits up to 4 s for those
         * flags (`hub/src/sync/syncEngine.ts` `CAPABILITY_WAIT_MS`), then
         * sends `set-session-config` and waits out that RPC's own 30 s
         * deadline (`shared/src/rpcMethods.ts` `DEFAULT_RPC_TIMEOUT_MS`):
         * 34 s before it answers either way. 40 s = 4 + 30 + margin, so the
         * client reads the hub's own answer (applied, or refused) instead of
         * timing out first and reporting a switch as not confirmed that the
         * hub then applies (MS-hubclients-1).
         */
        const val MODEL_SWITCH_CALL_TIMEOUT_MS: Long = 40_000L

        const val ARCHIVE_CALL_TIMEOUT_MS: Long = 120_000L

        /**
         * The client's budget for `POST /api/model-catalog/collect`, the page's
         * "read every machine again": the hub asks each online machine for its
         * list in turn and answers with the whole status once they have all
         * reported (web's own 180 s), so a slow machine must not be reported as
         * no answer at all.
         */
        const val CATALOG_COLLECT_CALL_TIMEOUT_MS: Long = 180_000L

        const val VISIBILITY_CALL_TIMEOUT_MS: Long = 5_000L

        val DEFAULT = HapiCallTimeouts()
    }
}

private fun readResponseText(response: Response): String {
    val text = response.body?.string().orEmpty()
    if (!response.isSuccessful) throw ApiError.from(response.code, text)
    return text
}

/** A response read whole, its status kept: for an endpoint that reads a refusal status as its answer. */
private class StatusText(val code: Int, val text: String)

/** Keep the cancellation hook active during the blocking body read, not just until headers arrive. */
private suspend fun Call.awaitResponseText(): String = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            continuation.resumeWith(runCatching { response.use(::readResponseText) })
        }

        override fun onFailure(call: Call, e: IOException) {
            if (!continuation.isCancelled) continuation.resumeWithException(e)
        }
    })
}

/** Suspends over [Call.enqueue]; cancelling the coroutine cancels the call. */
internal suspend fun Call.await(): Response = suspendCancellableCoroutine { continuation ->
    enqueue(object : Callback {
        override fun onResponse(call: Call, response: Response) {
            // Close the response when the coroutine was cancelled in the
            // hand-off window, so the connection is not leaked.
            continuation.resume(response) { _, resp, _ -> resp.close() }
        }

        override fun onFailure(call: Call, e: IOException) {
            if (!continuation.isCancelled) continuation.resumeWithException(e)
        }
    })
    continuation.invokeOnCancellation { cancel() }
}
