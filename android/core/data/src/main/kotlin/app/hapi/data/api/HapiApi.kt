package app.hapi.data.api

import app.hapi.protocol.wire.SessionReadStateRequest
import app.hapi.protocol.wire.SessionReadStateResponse
import app.hapi.data.auth.HubUrls
import app.hapi.protocol.wire.AgentAvailabilityResponse
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.AuthRequest
import app.hapi.protocol.wire.AuthResponse
import app.hapi.protocol.wire.AgyModelsResponse
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.CursorChatStoreStatus
import app.hapi.protocol.wire.MessageContextResponse
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.RestartRunnerResponse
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
import app.hapi.protocol.wire.MachineListDirectoryRequest
import app.hapi.protocol.wire.MachineListDirectoryResponse
import app.hapi.protocol.wire.MachinePathsExistsRequest
import app.hapi.protocol.wire.MachinePathsExistsResponse
import app.hapi.protocol.wire.MachinesResponse
import app.hapi.protocol.wire.MessagesResponse
import app.hapi.protocol.wire.OpencodeModelsResponse
import app.hapi.protocol.wire.OpencodeModelVariantsResponse
import app.hapi.protocol.wire.OpencodeReasoningEffortResponse
import app.hapi.protocol.wire.PasskeyListResponse
import app.hapi.protocol.wire.PasskeyLoginResponse
import app.hapi.protocol.wire.PasskeyLoginVerifyRequest
import app.hapi.protocol.wire.PasskeyOptionsRequest
import app.hapi.protocol.wire.PasskeyRegisterVerifyRequest
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.QueuedStateRequest
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.RegisterDeviceRequest
import app.hapi.protocol.wire.RenameMachineRequest
import app.hapi.protocol.wire.RenameSessionRequest
import app.hapi.protocol.wire.SetSessionTranslateInputRequest
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.HubSettingsResponse
import app.hapi.protocol.wire.ForkConversationRequest
import app.hapi.protocol.wire.ForkConversationResponse
import app.hapi.protocol.wire.ReopenSessionResponse
import app.hapi.protocol.wire.ResumeSessionRequest
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RewindConversationRequest
import app.hapi.protocol.wire.RewindConversationResponse
import app.hapi.protocol.wire.ScratchlistEntriesResponse
import app.hapi.protocol.wire.ScratchlistEntryCreateRequest
import app.hapi.protocol.wire.ScratchlistEntryResponse
import app.hapi.protocol.wire.ScratchlistEntryUpdateRequest
import app.hapi.protocol.wire.ScratchlistLimitsResponse
import app.hapi.protocol.wire.ScratchlistUploadResponse
import app.hapi.protocol.wire.SESSION_EXPORT_MOBILE_MAX_BYTES
import app.hapi.protocol.wire.SESSION_EXPORT_SCHEMA_VERSION
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SessionExportResponse
import app.hapi.protocol.wire.SessionResponse
import app.hapi.protocol.wire.SessionsResponse
import app.hapi.protocol.wire.SetSessionPinRequest
import app.hapi.protocol.wire.SessionTitleSuggestionResponse
import app.hapi.protocol.wire.SkillsResponse
import app.hapi.protocol.wire.SlashCommandsResponse
import app.hapi.protocol.wire.SpawnResponse
import app.hapi.protocol.wire.SpawnSessionRequest
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import app.hapi.protocol.wire.UnregisterDeviceRequest
import app.hapi.protocol.wire.UpdateSessionSummaryRequest
import app.hapi.protocol.wire.UploadFileRequest
import app.hapi.protocol.wire.UploadFileResponse
import app.hapi.protocol.wire.UsageQuotasResponse
import app.hapi.protocol.wire.UsageSummaryResponse
import app.hapi.protocol.wire.VisibilityRequest
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit
import kotlin.coroutines.cancellation.CancellationException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromStream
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

/** Raw scratchlist-attachment payload (`GET /api/sessions/:id/scratchlist/attachments/:attachmentId`). */
class ScratchlistAttachmentFile(
    val bytes: ByteArray,
    /** `Content-Type` response header (stored attachment metadata). */
    val mimeType: String?,
)

/**
 * Thrown by [HapiApi.getSessionExport] when the HTTP 200 response body exceeds
 * Android's safe export size cap ([maxBytes]) before full JSON decoding
 * completes, preventing uncaught [OutOfMemoryError] on constrained devices.
 */
class SessionExportResponseTooLargeException(
    val observedBytes: Long,
    val maxBytes: Long,
    /** True when [observedBytes] came from `Content-Length` rather than an early stream abort. */
    val exactBytes: Boolean,
) : IOException("Session export response exceeded $maxBytes byte limit (observed $observedBytes bytes)")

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
) : ChatSessionApi {
    /** Public production entry point: cleartext hub origins are rejected. */
    constructor(
        hubUrl: String,
        client: OkHttpClient,
        imageClient: OkHttpClient = client,
        authClient: OkHttpClient = client,
    ) : this(
        baseUrl = requireHttpsBaseUrl(hubUrl),
        client = client,
        imageClient = imageClient,
        authClient = authClient,
        callTimeouts = HapiCallTimeouts.DEFAULT,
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

    /** Auth write operations client (`POST /api/auth`, passkey login, 30 s total call timeout). */
    private val authWriteClient: OkHttpClient = authClient.newBuilder()
        .callTimeout(callTimeouts.writeMs, TimeUnit.MILLISECONDS)
        .build()

    /** Archive operations client (120 s total call timeout & read timeout, shares pool & dispatcher). */
    internal val archiveClient: OkHttpClient = client.newBuilder()
        .readTimeout(maxOf(client.readTimeoutMillis.toLong(), callTimeouts.archiveMs), TimeUnit.MILLISECONDS)
        .callTimeout(callTimeouts.archiveMs, TimeUnit.MILLISECONDS)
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
        /** Large uploads / voice transcription (exempt from callTimeout). */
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
    ): String {
        val (callClient, timeoutMs) = resolveClientAndTimeout(method, baseClient, tier)
        val request = Request.Builder().url(url).method(method, body).build()
        val call = callClient.newCall(request)
        val startedNanos = System.nanoTime()
        try {
            return call.await().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) throw ApiError.from(response.code, text)
                text
            }
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: IOException) {
            currentCoroutineContext().ensureActive()
            val timedOut = timeoutMs != null && timeoutMs > 0L && (
                (error is InterruptedIOException && error !is SocketTimeoutException && error.message == "timeout") ||
                    (call.isCanceled() && (System.nanoTime() - startedNanos) >= TimeUnit.MILLISECONDS.toNanos(timeoutMs))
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
    ): T {
        val text = executeRaw(method, url, body, client, tier)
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

    /** `GET /api/sessions` — `order = "updatedAt"` for pure recency. */
    suspend fun getSessions(limit: Int? = null, order: String? = null): SessionsResponse {
        val target = url("api", "sessions").apply {
            limit?.let { addQueryParameter("limit", it.toString()) }
            order?.let { addQueryParameter("order", it) }
        }
        return request("GET", target.build())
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
     *
     * Decodes directly from a byte-capped stream ([maxBytes], defaulting to
     * [SESSION_EXPORT_MOBILE_MAX_BYTES]) instead of buffering the full body as
     * a [String], failing cleanly with [SessionExportResponseTooLargeException]
     * if the response exceeds the device safety limit.
     */
    @OptIn(ExperimentalSerializationApi::class)
    suspend fun getSessionExport(
        sessionId: String,
        force: Boolean = false,
        maxBytes: Long = SESSION_EXPORT_MOBILE_MAX_BYTES,
    ): SessionExportResponse {
        val target = url("api", "sessions", sessionId, "export").apply {
            if (force) addQueryParameter("force", "true")
        }
        val req = Request.Builder().url(target.build()).get().build()
        val element = client.newCall(req).await().use { response ->
            val body = response.body
            if (!response.isSuccessful) {
                throw ApiError.from(response.code, body?.string().orEmpty())
            }
            if (body == null) {
                throw SerializationException("Empty session export response")
            }
            val declaredLength = body.contentLength()
            if (declaredLength > maxBytes) {
                throw SessionExportResponseTooLargeException(
                    observedBytes = declaredLength,
                    maxBytes = maxBytes,
                    exactBytes = true,
                )
            }
            BoundedSessionExportInputStream(body.byteStream(), maxBytes).use { bounded ->
                HapiJson.decodeFromStream<JsonElement>(bounded)
            }
        }
        val parsed = SessionExportResponse.from(element)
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
        }
        return request("GET", target.build(), tier = CallTimeoutTier.MESSAGES)
    }

    /** [MessagesApi] seam over [getMessages] — the window store's transport. */
    override suspend fun getMessages(sessionId: String, query: MessagesQuery): MessagesResponse = when (query) {
        is MessagesQuery.Latest -> getMessages(sessionId, limit = query.limit)
        is MessagesQuery.Before -> getMessages(
            sessionId,
            limit = query.limit,
            beforeSeq = query.beforeSeq,
            beforeAt = query.beforeAt,
        )
        is MessagesQuery.After -> getMessages(
            sessionId,
            limit = query.limit,
            afterSeq = query.afterSeq,
            afterAt = query.afterAt,
            untilSeq = query.untilSeq,
            untilAt = query.untilAt,
            epoch = query.epoch,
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

    override suspend fun retryIndeterminateMessage(sessionId: String, messageId: String): RetryIndeterminateMessageResponse =
        request("POST", url("api", "sessions", sessionId, "messages", messageId, "retry").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/messages/:messageId/steer`. */
    override suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse =
        request("POST", url("api", "sessions", sessionId, "messages", messageId, "steer").build(), EMPTY_JSON)

    /** `POST /api/sessions/:id/messages/queued-state` — resync optimistic sends after reconnect. */
    override suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "messages", "queued-state").build(),
            QueuedStateRequest(localIds).toJsonBody(),
        )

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

    /** `POST /api/sessions/:id/switch` — hand a terminal-controlled session to remote control. */
    suspend fun switchSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "switch").build(), EMPTY_JSON)
    }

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

    /**
     * `POST /api/sessions/:id/fork`. `messageLocalId == null` omits the field
     * (fork the current head — web parity: `messageLocalId ? {messageLocalId} : {}`;
     * [HapiJson] `explicitNulls = false` already elides nulls).
     */
    override suspend fun forkConversation(sessionId: String, messageLocalId: String?): ForkConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "fork").build(),
            ForkConversationRequest(messageLocalId).toJsonBody(),
        )

    /** `POST /api/sessions/:id/rewind` — truncates at the invoked boundary. */
    override suspend fun rewindConversation(sessionId: String, messageLocalId: String): RewindConversationResponse =
        request(
            "POST",
            url("api", "sessions", sessionId, "rewind").build(),
            RewindConversationRequest(messageLocalId).toJsonBody(),
        )

    /** `POST /api/sessions/:id/archive` — 409 for a plain inactive session. */
    suspend fun archiveSession(sessionId: String) {
        request<Unit>("POST", url("api", "sessions", sessionId, "archive").build(), EMPTY_JSON, tier = CallTimeoutTier.ARCHIVE)
    }

    override suspend fun resolveModelError(sessionId: String, eventId: String, bridge: Boolean) {
        val action = if (bridge) "bridge" else "acknowledge"
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model-error", action).build(),
            jsonBody(buildJsonObject { put("eventId", eventId) }),
        )
    }

    /** `DELETE /api/sessions/:id` — 409 while active (archive first). */
    suspend fun deleteSession(sessionId: String) {
        request<Unit>("DELETE", url("api", "sessions", sessionId).build())
    }

    /** `PATCH /api/sessions/:id` — rename (1–255 chars). */
    suspend fun renameSession(sessionId: String, name: String) {
        request<Unit>("PATCH", url("api", "sessions", sessionId).build(), RenameSessionRequest(name).toJsonBody())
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

    /** `PUT /api/hub-settings {followUpDefault}` — `'steer' | 'queue'`, owner only. */
    suspend fun setFollowUpDefault(value: String): HubSettingsResponse =
        request("PUT", url("api", "hub-settings").build(), mapOf("followUpDefault" to value).toJsonBody())

    /** `PUT /api/hub-settings {sessionSummaryContract}` — owner-only; one field per request (hub contract). */
    suspend fun setSessionSummaryContract(enabled: Boolean): HubSettingsResponse =
        request("PUT", url("api", "hub-settings").build(), mapOf("sessionSummaryContract" to enabled).toJsonBody())

    /** `GET /api/features`. */
    override suspend fun getFeatures(): FeaturesResponse =
        request("GET", url("api", "features").build())

    /** `GET /api/hub-settings`. */
    override suspend fun getHubSettings(): HubSettingsResponse =
        request("GET", url("api", "hub-settings").build())

    /** `PATCH /api/sessions/:id/summary` (1–255 chars). */
    suspend fun updateSessionSummary(sessionId: String, text: String) {
        request<Unit>(
            "PATCH",
            url("api", "sessions", sessionId, "summary").build(),
            UpdateSessionSummaryRequest(text).toJsonBody(),
        )
    }

    /** `POST /api/sessions/:id/title-suggestion` — hub capability `titleSuggestion`. */
    suspend fun suggestSessionTitle(sessionId: String): SessionTitleSuggestionResponse =
        request("POST", url("api", "sessions", sessionId, "title-suggestion").build(), EMPTY_JSON)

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

    /** `POST /api/sessions/:id/model` — string id, or null to clear back to the agent default. */
    override suspend fun setModel(sessionId: String, model: String?) {
        setModelElement(sessionId, model?.let(::JsonPrimitive) ?: JsonNull)
    }

    /** `POST /api/sessions/:id/model` — `{provider, modelId}` variant (pi). */
    suspend fun setModel(sessionId: String, provider: String, modelId: String) {
        setModelElement(
            sessionId,
            buildJsonObject {
                put("provider", provider)
                put("modelId", modelId)
            },
        )
    }

    private suspend fun setModelElement(sessionId: String, model: JsonElement) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "model").build(),
            jsonBody(buildJsonObject { put("model", model) }),
        )
    }

    /** `POST /api/sessions/:id/model-reasoning-effort` (codex, opencode) — null clears. */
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

    /** `POST /api/sessions/:id/service-tier` (codex) — `'fast' | 'standard'` (standard = explicit off). */
    override suspend fun setServiceTier(sessionId: String, serviceTier: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "service-tier").build(),
            jsonBody(buildJsonObject { put("serviceTier", serviceTier) }),
        )
    }

    /** `POST /api/sessions/:id/collaboration-mode` (codex) — `'default' | 'plan'`. */
    suspend fun setCollaborationMode(sessionId: String, mode: String) {
        request<Unit>(
            "POST",
            url("api", "sessions", sessionId, "collaboration-mode").build(),
            jsonBody(buildJsonObject { put("mode", mode) }),
        )
    }

    /** `POST /api/sessions/:id/copilot-agent-mode` (copilot). */
    suspend fun setCopilotAgentMode(sessionId: String, mode: String) {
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

    override suspend fun getSessionDclModels(sessionId: String): CodexModelsResponse =
        request("GET", url("api", "sessions", sessionId, "dcl-models").build())

    /**
     * `GET /api/sessions/:id/opencode-reasoning-effort-options` — dynamic
     * efforts of the active opencode model (empty list ⇒ hide the section).
     */
    override suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): OpencodeReasoningEffortResponse =
        request("GET", url("api", "sessions", sessionId, "opencode-reasoning-effort-options").build())

    /**
     * `GET /api/sessions/:id/grok-reasoning-effort-options` — dynamic efforts
     * of the active grok model (empty list ⇒ hide the section).
     */
    override suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        request("GET", url("api", "sessions", sessionId, "grok-reasoning-effort-options").build())

    /** `GET /api/sessions/:id/pi-models` — the active Pi session's model catalog. */
    override suspend fun getSessionPiModels(sessionId: String): PiModelsResponse =
        request("GET", url("api", "sessions", sessionId, "pi-models").build())

    /** `GET /api/sessions/:id/cursor-models` — ACP wires + CLI skus of the active cursor session. */
    override suspend fun getSessionCursorModels(sessionId: String): CursorModelsResponse =
        request("GET", url("api", "sessions", sessionId, "cursor-models").build())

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
    suspend fun getMachineCodexModels(machineId: String): CodexModelsResponse =
        request("GET", url("api", "machines", machineId, "codex-models").build())

    suspend fun getMachineDclModels(machineId: String): CodexModelsResponse =
        request("GET", url("api", "machines", machineId, "dcl-models").build())

    // -------------------------------------------- flavor model catalogs --
    // Pre-spawn per-flavor model catalogs (web ref: `web/src/api/client.ts`,
    // `web/src/components/NewSession/index.tsx`). All RPC-wrapped — check
    // `success`; a runner without the machine RPC answers 503 `rpc_target_missing`
    // → [ApiError] and callers hide/fall back the picker.

    /** `GET /api/machines/:id/agy-models?refresh=true` — refresh skips the machine's catalog cache (Retry only). */
    suspend fun getMachineAgyModels(machineId: String, refresh: Boolean = false): AgyModelsResponse {
        val target = url("api", "machines", machineId, "agy-models")
        if (refresh) target.addQueryParameter("refresh", "true")
        return request("GET", target.build())
    }

    /** `GET /api/machines/:id/pi-models`. */
    suspend fun getMachinePiModels(machineId: String): PiModelsResponse =
        request("GET", url("api", "machines", machineId, "pi-models").build())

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
     * `GET /api/sessions/:id/file?path=[&maxBytes=]` — `content` is base64;
     * decode before display. [maxBytes] (hub caps at 10 MiB) asks the CLI to
     * refuse oversized files instead of streaming them; the response still
     * carries the on-disk [FileReadResponse.size].
     */
    suspend fun readSessionFile(sessionId: String, path: String, maxBytes: Long? = null): FileReadResponse {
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

    suspend fun getUsageQuotas(refresh: Boolean = false): UsageQuotasResponse {
        val target = url("api", "usage", "quotas")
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

    private companion object {
        fun requireHttpsBaseUrl(raw: String): HttpUrl = HubUrls.normalize(raw)
            ?.toHttpUrl()
            ?: throw IllegalArgumentException("Invalid HTTPS hub URL: $raw")

        val JSON_MEDIA_TYPE = "application/json".toMediaType()

        /** Reusable `{}` body for POSTs whose zod schema is an empty object. */
        val EMPTY_JSON: RequestBody = "{}".toRequestBody(JSON_MEDIA_TYPE)
    }
}

/**
 * Graded per-endpoint OkHttp `callTimeout` budgets for [HapiApi]:
 * - [messagesMs] (20 s): message page / context reads
 * - [writeMs] (30 s): regular write operations
 * - [archiveMs] (120 s): session archive
 * - [visibilityMs] (5 s): visibility heartbeats
 * Large uploads and voice transcription are explicitly exempt (`callTimeout = 0`).
 */
internal data class HapiCallTimeouts(
    val messagesMs: Long = MESSAGES_CALL_TIMEOUT_MS,
    val writeMs: Long = WRITE_CALL_TIMEOUT_MS,
    val archiveMs: Long = ARCHIVE_CALL_TIMEOUT_MS,
    val visibilityMs: Long = VISIBILITY_CALL_TIMEOUT_MS,
) {
    companion object {
        const val MESSAGES_CALL_TIMEOUT_MS: Long = 20_000L
        const val WRITE_CALL_TIMEOUT_MS: Long = 30_000L
        const val ARCHIVE_CALL_TIMEOUT_MS: Long = 120_000L
        const val VISIBILITY_CALL_TIMEOUT_MS: Long = 5_000L

        val DEFAULT = HapiCallTimeouts()
    }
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

/**
 * Input stream wrapper that enforces a hard decompressed byte ceiling on
 * session export responses so chunked/gzipped bodies cannot grow unchecked in
 * heap during JSON parsing.
 */
private class BoundedSessionExportInputStream(
    private val delegate: InputStream,
    private val maxBytes: Long,
) : InputStream() {
    private var readBytes: Long = 0L

    override fun read(): Int {
        val b = delegate.read()
        if (b != -1) {
            readBytes += 1
            if (readBytes > maxBytes) {
                throw SessionExportResponseTooLargeException(
                    observedBytes = readBytes,
                    maxBytes = maxBytes,
                    exactBytes = false,
                )
            }
        }
        return b
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len <= 0) return 0
        val remaining = maxBytes - readBytes
        val toRead = if (remaining >= len.toLong()) len else (remaining + 1L).toInt()
        val count = delegate.read(b, off, toRead)
        if (count > 0) {
            readBytes += count
            if (readBytes > maxBytes) {
                throw SessionExportResponseTooLargeException(
                    observedBytes = readBytes,
                    maxBytes = maxBytes,
                    exactBytes = false,
                )
            }
        }
        return count
    }

    override fun close() {
        delegate.close()
    }
}
