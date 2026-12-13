package app.hapi.companion.feature.chat.voice

import app.hapi.companion.feature.chat.composer.AudioRecordStreamingSource
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.companion.feature.settings.VoicePrefs
import app.hapi.data.api.VoiceApi
import app.hapi.protocol.voice.VoiceBackendKind
import app.hapi.protocol.voice.VoiceConnectContext
import app.hapi.protocol.voice.VoiceContextEvent
import app.hapi.protocol.voice.VoiceContextFormatters
import app.hapi.protocol.voice.VoiceContextPermissionRequest
import app.hapi.protocol.voice.VoiceContextTracker
import app.hapi.protocol.voice.VoiceSessionContext
import app.hapi.protocol.voice.VoiceToolResults
import app.hapi.protocol.voice.buildResolvedVoiceSystemPrompt
import app.hapi.protocol.voice.encodeVoiceSystemPromptForProxy
import app.hapi.protocol.voice.truncatePromptForProxy
import app.hapi.protocol.wire.HapiJson
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/** How long the handshake may take before the connection counts as failed (web `VOICE_WS_HANDSHAKE_TIMEOUT_MS`). */
internal const val VOICE_HANDSHAKE_TIMEOUT_MS: Long = 10_000L

/** Reconnect attempts after a failure, each waiting [voiceReconnectDelayMs] (web `VOICE_WS_MAX_RECONNECT_ATTEMPTS`). */
internal const val VOICE_MAX_RECONNECT_ATTEMPTS: Int = 3

/** First reconnect delay; each further attempt doubles it (web `VOICE_WS_RECONNECT_BASE_DELAY_MS`). */
internal const val VOICE_RECONNECT_BASE_DELAY_MS: Long = 1_000L

/**
 * How long a started model turn may stay silent before the microphone is
 * re-opened (web `VOICE_TURN_COMPLETE_WATCHDOG_MS`): a `modelTurn` without its
 * `turnComplete` used to gate uplink audio for the rest of the session.
 */
internal const val VOICE_TURN_COMPLETE_WATCHDOG_MS: Long = 15_000L

/** Web `getVoiceReconnectDelayMs`: 1s, 2s, 4s, … */
internal fun voiceReconnectDelayMs(attempt: Int): Long {
    val normalized = attempt.coerceAtLeast(1)
    return VOICE_RECONNECT_BASE_DELAY_MS shl (normalized - 1)
}

sealed interface VoiceAssistantState {
    data object Idle : VoiceAssistantState
    data class Connecting(val backend: String) : VoiceAssistantState
    data class Connected(
        val backend: String,
        val muted: Boolean = false,
        val modelSpeaking: Boolean = false,
    ) : VoiceAssistantState

    data class Error(val kind: ErrorKind, val detail: String? = null) : VoiceAssistantState

    enum class ErrorKind {
        NO_BACKEND,
        ELEVENLABS_UNSUPPORTED,
        FAILED,
    }
}

interface VoiceAssistantSocket {
    fun sendText(text: String): Boolean
    fun close(code: Int = 1000, reason: String = "done")
}

interface VoiceAssistantSocketCallbacks {
    fun onOpen()
    fun onMessage(text: String)
    fun onClosed(reason: String?)
    fun onFailure(message: String?)
}

interface VoiceAssistantSocketFactory {
    fun connect(url: String, callbacks: VoiceAssistantSocketCallbacks): VoiceAssistantSocket
}

interface VoicePcmCapture {
    fun start(onChunk: (ByteArray) -> Unit)
    fun stop()
    fun release()
}

interface VoicePcmPlayback {
    fun enqueueBase64(base64Pcm: String)
    fun clear()
    fun release()
}

internal class OkHttpVoiceAssistantSocketFactory(
    private val client: OkHttpClient,
) : VoiceAssistantSocketFactory {
    override fun connect(url: String, callbacks: VoiceAssistantSocketCallbacks): VoiceAssistantSocket {
        val request = Request.Builder().url(url).build()
        // OkHttp reports a peer-initiated close as onClosing *and* onClosed, and a
        // failure as onFailure after either: the controller must hear it once, or
        // one dropped socket would schedule two reconnects.
        val settled = AtomicBoolean(false)
        fun reportClosed(reason: String?) {
            if (settled.compareAndSet(false, true)) callbacks.onClosed(reason)
        }
        val ws = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) = callbacks.onOpen()
                override fun onMessage(webSocket: WebSocket, text: String) = callbacks.onMessage(text)
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                    reportClosed(reason)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = reportClosed(reason)
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (settled.compareAndSet(false, true)) callbacks.onFailure(t.message)
                }
            },
        )
        return object : VoiceAssistantSocket {
            override fun sendText(text: String): Boolean = ws.send(text)
            override fun close(code: Int, reason: String) {
                ws.close(code, reason)
            }
        }
    }
}

internal class AudioRecordVoicePcmCapture : VoicePcmCapture {
    private val source = AudioRecordStreamingSource()
    override fun start(onChunk: (ByteArray) -> Unit) = source.startCapture(onChunk)
    override fun stop() = source.stopCapture()
    override fun release() = source.release()
}

class VoiceAssistantController(
    private val voiceApi: VoiceApi,
    private val voicePrefs: VoicePrefs,
    private val dictationPrefs: DictationPrefs,
    private val baseUrlProvider: () -> String,
    private val credentialProvider: suspend () -> String?,
    private val socketFactory: VoiceAssistantSocketFactory,
    private val captureFactory: () -> VoicePcmCapture = { AudioRecordVoicePcmCapture() },
    private val playbackFactory: () -> VoicePcmPlayback = { AudioTrackVoicePcmPlayback() },
    private val onSendAgentMessage: suspend (String) -> Boolean,
    private val onResolvePermission: suspend (requestId: String, allow: Boolean) -> Unit,
    private val scope: CoroutineScope,
    /** The session context to send (web `registerVoiceHooksStore`'s getters); null when the chat has none yet. */
    private val contextProvider: () -> VoiceSessionContext? = { null },
) {
    private val mutableState = MutableStateFlow<VoiceAssistantState>(VoiceAssistantState.Idle)
    val state: StateFlow<VoiceAssistantState> = mutableState.asStateFlow()

    /** One connection attempt: its plan, whether it completed the handshake, and what it is for. */
    private class Connection(
        val id: Int,
        val plan: ConnectionPlan,
        val attempt: Int,
        val reconnecting: Boolean,
        var ready: Boolean = false,
    )

    private class ConnectionPlan(
        val backend: String,
        val wsUrl: String,
        val proactive: Boolean,
    )

    /** Session generation: bumped by [start] / [stopInternal]; every callback carries the one it was born with. */
    private var generation = 0
    private var connectionSeq = 0
    private var connection: Connection? = null
    private var activeSocket: VoiceAssistantSocket? = null
    private var activeCapture: VoicePcmCapture? = null
    private var activePlayback: VoicePcmPlayback? = null
    private var captureStarted = false
    private var eventSeq = 0
    private var intentionalStop = false
    private var micMuted = false
    private var modelSpeaking = false
    private var sessionTitle: String = ""
    private var sessionSummary: String? = null
    private var handshakeJob: Job? = null
    private var reconnectJob: Job? = null
    private var watchdogJob: Job? = null
    /** Frames a socket refused (`sendText` → false): dropped, never queued. */
    private var droppedFrames = 0
    private var latestContext: VoiceSessionContext? = null
    private val contextTracker = VoiceContextTracker()
    /**
     * Web `QwenVoiceSessionImpl.currentInstructions`: the composed base the hub's
     * own session.update applied, so a context update joins it instead of
     * replacing the instructions with the bare context.
     */
    private var qwenCurrentInstructions: String? = null

    /** Uplink frames the transport refused and dropped (backpressure; nothing is queued). */
    internal val droppedUplinkFrames: Int get() = droppedFrames

    fun toggle(sessionTitle: String, sessionSummary: String?) {
        if (mutableState.value is VoiceAssistantState.Idle || mutableState.value is VoiceAssistantState.Error) {
            start(sessionTitle, sessionSummary)
        } else {
            stop()
        }
    }

    fun start(sessionTitle: String, sessionSummary: String?) {
        stopInternal(resetToIdle = false)
        intentionalStop = false
        val gen = generation
        micMuted = false
        modelSpeaking = false
        droppedFrames = 0
        this.sessionTitle = sessionTitle
        this.sessionSummary = sessionSummary
        latestContext = contextProvider()
        recordContextNotice(latestContext)
        contextTracker.reset()
        qwenCurrentInstructions = null
        scope.launch {
            try {
                val plan = resolvePlan(gen) ?: return@launch
                if (gen != generation || intentionalStop) return@launch
                connect(gen, plan, attempt = 0, reconnecting = false)
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                failWith(gen, VoiceAssistantState.ErrorKind.FAILED, e.message)
            }
        }
    }

    /**
     * The chat's context changed (web `voiceHooks.onMessages` /
     * `onPermissionRequested` / `onReady`, which `SessionChat` fires from its
     * effects): new messages and the ready edge go out silently, a new
     * permission request is announced.
     */
    fun onContextChanged(context: VoiceSessionContext?) {
        if (context == null) return
        latestContext = context
        val current = connection
        if (current == null || !current.ready || intentionalStop || context.session.id.isEmpty()) {
            // Nothing live to tell: take this as the baseline the connect payload will carry.
            contextTracker.prime(context)
            return
        }
        for (event in contextTracker.diff(context)) {
            when (event) {
                is VoiceContextEvent.Messages -> {
                    val formatted = VoiceContextFormatters.newMessages(
                        event.sessionId,
                        event.messages,
                        context.session.agentLabel,
                    ) ?: continue
                    sendSilentContext(current.plan.backend, formatted)
                }
                is VoiceContextEvent.PermissionRequested -> {
                    // Web `reportTextUpdate`: a permission request is spoken, not whispered.
                    announce(
                        VoiceContextFormatters.permissionRequest(
                            sessionId = event.sessionId,
                            requestId = event.request.requestId,
                            toolName = event.request.toolName,
                            toolArguments = event.request.arguments,
                            agentLabel = context.session.agentLabel,
                        ),
                    )
                }
                is VoiceContextEvent.Ready -> {
                    // Web `onReady` without the proactive flag: silent context.
                    sendSilentContext(
                        current.plan.backend,
                        VoiceContextFormatters.readyEvent(event.sessionId, event.lastAssistantText),
                    )
                }
            }
        }
    }

    /** True while [gen] is the live session and [conn] its live connection. */
    private fun isLive(gen: Int, conn: Connection): Boolean =
        gen == generation && !intentionalStop && connection === conn

    private suspend fun resolvePlan(gen: Int): ConnectionPlan? {
        val settings = voicePrefs.settings.first()
        val lang = dictationPrefs.language.first()
        val backendInfo = voiceApi.getVoiceBackend()
        val backend = when {
            settings.backend != null && settings.backend in backendInfo.backends -> settings.backend
            backendInfo.backend != null && backendInfo.backend in backendInfo.backends -> backendInfo.backend
            backendInfo.backends.isNotEmpty() -> backendInfo.backends.first()
            else -> settings.backend ?: backendInfo.backend
        }
        if (backend.isNullOrBlank()) {
            failWith(gen, VoiceAssistantState.ErrorKind.NO_BACKEND, null)
            return null
        }
        if (backend == "elevenlabs") {
            failWith(gen, VoiceAssistantState.ErrorKind.ELEVENLABS_UNSUPPORTED, null)
            return null
        }
        if (gen == generation) mutableState.value = VoiceAssistantState.Connecting(backend)

        // The composed prompt (platform rules + identity + character + language) rides in
        // ?systemPrompt= so the hub's setup applies it on every backend, as on the web.
        val systemInstruction = buildResolvedVoiceSystemPrompt(
            prefs = settings.toPersonalityPreferences(),
            language = lang,
            backend = VoiceBackendKind.fromId(backend) ?: VoiceBackendKind.GEMINI_LIVE,
        )
        // Truncate before encoding so a long prompt is trimmed rather than silently dropped by the hub.
        val promptParam = encodeVoiceSystemPromptForProxy(truncatePromptForProxy(systemInstruction))
        if (backend == "qwen-realtime") qwenCurrentInstructions = systemInstruction

        val credential = credentialProvider()?.takeIf { it.isNotBlank() }
        val voiceId = settings.voiceIdFor(backend)
        val wsUrl = when (backend) {
            "gemini-live" -> {
                val tokenRes = voiceApi.postGeminiToken()
                if (!tokenRes.allowed) {
                    failWith(gen, VoiceAssistantState.ErrorKind.FAILED, tokenRes.error)
                    return null
                }
                buildWsUrl(
                    rawUrl = tokenRes.wsUrl ?: "/api/voice/gemini-ws",
                    defaultPath = "/api/voice/gemini-ws",
                    credential = credential,
                    voiceId = voiceId,
                    language = lang,
                    systemPrompt = promptParam,
                    affectiveDialog = settings.geminiAffectiveDialog,
                )
            }
            "qwen-realtime" -> {
                val tokenRes = voiceApi.postQwenToken()
                if (!tokenRes.allowed) {
                    failWith(gen, VoiceAssistantState.ErrorKind.FAILED, tokenRes.error)
                    return null
                }
                buildWsUrl(
                    rawUrl = tokenRes.wsUrl ?: "/api/voice/qwen-ws",
                    defaultPath = "/api/voice/qwen-ws",
                    credential = credential,
                    voiceId = voiceId,
                    language = lang,
                    systemPrompt = promptParam,
                )
            }
            else -> {
                failWith(gen, VoiceAssistantState.ErrorKind.NO_BACKEND, null)
                return null
            }
        }
        return ConnectionPlan(backend = backend, wsUrl = wsUrl, proactive = settings.proactiveOpening)
    }

    private fun connect(gen: Int, plan: ConnectionPlan, attempt: Int, reconnecting: Boolean) {
        if (gen != generation || intentionalStop) return
        val conn = Connection(
            id = ++connectionSeq,
            plan = plan,
            attempt = attempt,
            reconnecting = reconnecting,
        )
        connection = conn
        mutableState.value = VoiceAssistantState.Connecting(plan.backend)
        val playback = activePlayback ?: playbackFactory().also { activePlayback = it }
        val capture = activeCapture ?: captureFactory().also { activeCapture = it }

        val callbacks = object : VoiceAssistantSocketCallbacks {
            override fun onOpen() = Unit

            override fun onMessage(text: String) {
                if (!isLive(gen, conn)) return
                handleMessage(gen, conn, capture, playback, text)
            }

            override fun onClosed(reason: String?) {
                if (!isLive(gen, conn)) return
                onDropped(gen, conn, reason?.takeIf { it.isNotBlank() } ?: "socket closed")
            }

            override fun onFailure(message: String?) {
                if (!isLive(gen, conn)) return
                onDropped(gen, conn, message?.takeIf { it.isNotBlank() } ?: "socket failed")
            }
        }

        val socket = try {
            socketFactory.connect(plan.wsUrl, callbacks)
        } catch (e: Exception) {
            onDropped(gen, conn, e.message ?: "connect failed")
            return
        }
        if (!isLive(gen, conn)) {
            // A failure delivered synchronously already discarded this attempt.
            runCatching { socket.close() }
            return
        }
        activeSocket = socket
        armHandshakeTimeout(gen, conn)
    }

    private fun armHandshakeTimeout(gen: Int, conn: Connection) {
        handshakeJob?.cancel()
        handshakeJob = scope.launch {
            delay(VOICE_HANDSHAKE_TIMEOUT_MS)
            if (!isLive(gen, conn) || conn.ready) return@launch
            onDropped(gen, conn, "handshake timed out after ${VOICE_HANDSHAKE_TIMEOUT_MS / 1000}s")
        }
    }

    /** One socket is gone (or never came up): drop it, then reconnect or give up. */
    private fun onDropped(gen: Int, conn: Connection, detail: String) {
        if (!isLive(gen, conn)) return
        handshakeJob?.cancel()
        handshakeJob = null
        watchdogJob?.cancel()
        watchdogJob = null
        connection = null
        val socket = activeSocket
        activeSocket = null
        runCatching { socket?.close() }
        modelSpeaking = false
        runCatching { activeCapture?.stop() }
        captureStarted = false
        runCatching { activePlayback?.clear() }
        scheduleReconnect(gen, conn.plan, conn.attempt + 1, detail)
    }

    private fun scheduleReconnect(gen: Int, plan: ConnectionPlan, attempt: Int, detail: String) {
        if (gen != generation || intentionalStop) return
        if (attempt > VOICE_MAX_RECONNECT_ATTEMPTS) {
            giveUp(gen, detail)
            return
        }
        val delayMs = voiceReconnectDelayMs(attempt)
        mutableState.value = VoiceAssistantState.Connecting(plan.backend)
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(delayMs)
            if (gen != generation || intentionalStop) return@launch
            connect(gen, plan, attempt, reconnecting = true)
        }
    }

    /** The reconnects are spent: the user gets an error that says what went wrong, not a silent end. */
    private fun giveUp(gen: Int, lastDetail: String) {
        if (gen != generation) return
        val detail = "Voice connection failed after $VOICE_MAX_RECONNECT_ATTEMPTS reconnect attempts: $lastDetail"
        stopInternal(resetToIdle = false)
        mutableState.value = VoiceAssistantState.Error(VoiceAssistantState.ErrorKind.FAILED, detail)
    }

    private fun handleMessage(
        gen: Int,
        conn: Connection,
        capture: VoicePcmCapture,
        playback: VoicePcmPlayback,
        text: String,
    ) {
        val obj = runCatching { HapiJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return
        if (conn.plan.backend == "gemini-live") {
            if (obj.containsKey("setupComplete")) {
                onConnectionReady(gen, conn, capture)
                return
            }
            handleGeminiMessage(gen, conn, obj, playback)
        } else {
            val type = obj["type"]?.jsonPrimitive?.contentOrNull.orEmpty()
            if (type == "session.updated" && !conn.ready) {
                onConnectionReady(gen, conn, capture)
                return
            }
            handleQwenMessage(gen, conn, obj, type, playback)
        }
    }

    private fun onConnectionReady(gen: Int, conn: Connection, capture: VoicePcmCapture) {
        if (!isLive(gen, conn) || conn.ready) return
        conn.ready = true
        handshakeJob?.cancel()
        handshakeJob = null
        try {
            if (!captureStarted) {
                capture.start { chunk -> onCaptureChunk(gen, conn.plan.backend, chunk) }
                captureStarted = true
            }
            mutableState.value = VoiceAssistantState.Connected(
                backend = conn.plan.backend,
                muted = micMuted,
                modelSpeaking = false,
            )
            // Web `deliverVoiceSessionContextAfterConnect`: replayed after every setup,
            // because a reconnect opens a brand-new model session.
            deliverConnectContext(gen, conn.plan.backend)
            // Only the opening turn is spoken once; a reconnect must not re-greet out of nowhere.
            if (!conn.reconnecting) sendOpener(gen, conn.plan.backend)
        } catch (e: Exception) {
            onDropped(gen, conn, e.message ?: "capture failed")
        }
    }

    private fun onCaptureChunk(gen: Int, backend: String, chunk: ByteArray) {
        if (gen != generation || intentionalStop) return
        if (micMuted) return
        if (backend == "gemini-live" && modelSpeaking) return
        val b64 = Base64.getEncoder().encodeToString(chunk)
        val payload = if (backend == "gemini-live") {
            buildJsonObject {
                put(
                    "realtimeInput",
                    buildJsonObject {
                        put(
                            "mediaChunks",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("mimeType", JsonPrimitive("audio/pcm;rate=16000"))
                                        put("data", JsonPrimitive(b64))
                                    },
                                )
                            },
                        )
                    },
                )
            }
        } else {
            buildJsonObject {
                put("event_id", JsonPrimitive("evt_${++eventSeq}"))
                put("type", JsonPrimitive("input_audio_buffer.append"))
                put("audio", JsonPrimitive(b64))
            }
        }
        // Backpressure, as the web's `shouldDropUplinkAudioFrame`: a socket that will
        // not take the frame loses it — there is no queue to grow.
        sendFrame(payload.toString())
    }

    /**
     * Web `storeVoiceContextNotice` (`web/src/lib/voice-context.tsx`, which
     * stores `prepareVoiceSession().notice` before the transport starts): what
     * the prepared context had to say — the history streamed after connect, or
     * shortened to fit the backend's wire limit — kept in one [VoicePrefs] key
     * so the Advanced page's card can report the last session. A session whose
     * history rode in whole has nothing to say: the key is cleared, as the web
     * removes it for an empty notice.
     *
     * The sentence is the plan's own (`VoiceContextFormatters.sessionPlan`), the
     * same one [deliverConnectContext] hands the transport, so the card cannot
     * claim something the wire did not do.
     */
    private fun recordContextNotice(context: VoiceSessionContext?) {
        if (context == null) return
        val notice = VoiceContextFormatters
            .sessionPlan(context.session, context.messages, context.session.agentLabel)
            .notice
            ?.takeIf { it.isNotBlank() }
        scope.launch { voicePrefs.setContextNotice(notice) }
    }

    private fun deliverConnectContext(gen: Int, backend: String) {
        val context = contextProvider() ?: latestContext
        if (context == null) {
            // No chat snapshot yet (older wiring): the title line the chat handed over.
            val fallback = buildString {
                append("Active coding session: ").append(sessionTitle)
                if (!sessionSummary.isNullOrBlank()) append("\n").append(sessionSummary)
            }
            sendSilentContext(backend, fallback)
            return
        }
        latestContext = context
        // The connect payload carries the whole snapshot: everything in it is already reported.
        contextTracker.prime(context)
        val connect: VoiceConnectContext = VoiceContextFormatters.connectContext(context)
        for (payload in connect.silentContexts) {
            if (gen != generation || intentionalStop) return
            sendSilentContext(backend, payload)
        }
    }

    private fun sendOpener(gen: Int, backend: String) {
        if (gen != generation || intentionalStop) return
        val proactive = connection?.plan?.proactive == true
        if (backend == "gemini-live") {
            val opener = if (proactive) {
                "[Summarize] Based on all session context above, give the user a brief spoken summary of what the coding agent has been doing, then wait."
            } else {
                "[Greet the user. Say a brief hello and invite them to speak. Do not mention Gemini or any model name.]"
            }
            sendGeminiClientContent(opener, turnComplete = true)
        } else {
            val opener = if (proactive) {
                "Based on all session context above, give me a brief spoken summary of what the coding agent has been doing, then wait."
            } else {
                "[Greet the user. Say a brief hello and invite them to speak. Do not mention Qwen or any model name.]"
            }
            sendQwenTextMessage(opener)
        }
    }

    private fun handleGeminiMessage(gen: Int, conn: Connection, obj: JsonObject, playback: VoicePcmPlayback) {
        val sc = obj["serverContent"] as? JsonObject
        if (sc != null) {
            if (sc["interrupted"]?.jsonPrimitive?.contentOrNull == "true") {
                playback.clear()
                updateSpeaking(false)
            }
            val modelTurn = sc["modelTurn"] as? JsonObject
            val parts = modelTurn?.get("parts") as? JsonArray
            if (parts != null) {
                updateSpeaking(true)
                parts.forEach { el ->
                    val data = el.jsonObject["inlineData"]?.jsonObject?.get("data")?.jsonPrimitive?.contentOrNull
                    if (!data.isNullOrBlank()) playback.enqueueBase64(data)
                }
            }
            if (sc["turnComplete"]?.jsonPrimitive?.contentOrNull == "true") {
                updateSpeaking(false)
            }
        }
        val toolCalls = (obj["toolCall"] as? JsonObject)?.get("functionCalls") as? JsonArray
        if (toolCalls != null && toolCalls.isNotEmpty()) {
            scope.launch {
                val responses = buildJsonArray {
                    toolCalls.forEach { callEl ->
                        val callObj = callEl.jsonObject
                        val id = callObj["id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        val name = callObj["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                        val args = callObj["args"] as? JsonObject ?: buildJsonObject {}
                        val result = executeToolCall(name, args)
                        add(
                            buildJsonObject {
                                put("id", JsonPrimitive(id))
                                put("name", JsonPrimitive(name))
                                put("response", buildJsonObject { put("result", JsonPrimitive(result)) })
                            },
                        )
                    }
                }
                if (gen != generation || intentionalStop || connection !== conn) return@launch
                val payload = buildJsonObject {
                    put("toolResponse", buildJsonObject { put("functionResponses", responses) })
                }
                sendFrame(payload.toString())
            }
        }
    }

    private fun handleQwenMessage(
        gen: Int,
        conn: Connection,
        obj: JsonObject,
        type: String,
        playback: VoicePcmPlayback,
    ) {
        when (type) {
            "response.audio.delta" -> {
                val delta = obj["delta"]?.jsonPrimitive?.contentOrNull
                if (!delta.isNullOrBlank()) {
                    updateSpeaking(true)
                    playback.enqueueBase64(delta)
                }
            }
            "response.done" -> updateSpeaking(false)
            "input_audio_buffer.speech_started" -> {
                playback.clear()
                updateSpeaking(false)
            }
            "response.function_call_arguments.done" -> {
                val callId = obj["call_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val fnName = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val argsRaw = obj["arguments"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val args = runCatching { HapiJson.parseToJsonElement(argsRaw).jsonObject }.getOrElse { buildJsonObject {} }
                scope.launch {
                    val result = executeToolCall(fnName, args)
                    if (gen != generation || intentionalStop || connection !== conn) return@launch
                    sendQwenEvent(
                        "conversation.item.create",
                        buildJsonObject {
                            put(
                                "item",
                                buildJsonObject {
                                    put("type", JsonPrimitive("function_call_output"))
                                    put("call_id", JsonPrimitive(callId))
                                    put("output", JsonPrimitive(result))
                                },
                            )
                        },
                    )
                    sendQwenEvent("response.create", buildJsonObject {})
                }
            }
            "error" -> {
                val msg = (obj["error"] as? JsonObject)?.get("message")?.jsonPrimitive?.contentOrNull
                stopInternal(resetToIdle = false)
                mutableState.value = VoiceAssistantState.Error(VoiceAssistantState.ErrorKind.FAILED, msg)
            }
        }
    }

    /**
     * A client tool call (web `realtimeClientTools`). `processPermissionRequest`'s
     * schema carries only `decision`, so the decision lands on the first pending
     * request and its id comes back in the result; with nothing pending the model
     * is told exactly that instead of guessing.
     */
    private suspend fun executeToolCall(name: String, args: JsonObject): String = when (name) {
        "messageCodingAgent" -> {
            val msg = args["message"]?.jsonPrimitive?.contentOrNull.orEmpty().trim()
            when {
                msg.isEmpty() -> VoiceToolResults.INVALID_MESSAGE
                onSendAgentMessage(msg) -> VoiceToolResults.MESSAGE_SENT
                else -> VoiceToolResults.SEND_FAILED
            }
        }
        "processPermissionRequest" -> {
            val decision = args["decision"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase()
            if (decision != "allow" && decision != "deny") {
                VoiceToolResults.INVALID_DECISION
            } else {
                val pending = currentPendingRequests()
                // The context shows request ids, so the model may name one; honour it
                // when it is still pending, otherwise decide the first one, as the web does.
                val requestedId = args["requestId"]?.jsonPrimitive?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                val target = pending.firstOrNull { it.requestId == requestedId } ?: pending.firstOrNull()
                if (target == null) {
                    VoiceToolResults.NO_PENDING_REQUEST
                } else {
                    val failure = runCatching { onResolvePermission(target.requestId, decision == "allow") }.exceptionOrNull()
                    if (failure != null) {
                        VoiceToolResults.permissionFailed(decision)
                    } else {
                        VoiceToolResults.permissionDone(target.requestId, decision)
                    }
                }
            }
        }
        else -> VoiceToolResults.unknownTool(name)
    }

    private fun currentPendingRequests(): List<VoiceContextPermissionRequest> =
        (contextProvider() ?: latestContext)?.pendingRequests.orEmpty()

    fun toggleMute() {
        micMuted = !micMuted
        val cur = mutableState.value
        if (cur is VoiceAssistantState.Connected) {
            mutableState.value = cur.copy(muted = micMuted)
        }
    }

    fun stop() {
        stopInternal(resetToIdle = true)
    }

    fun dismissError() {
        if (mutableState.value is VoiceAssistantState.Error) {
            mutableState.value = VoiceAssistantState.Idle
        }
    }

    private fun stopInternal(resetToIdle: Boolean) {
        // Invalidates every callback in flight: a discarded socket's late close
        // must not end the session that replaced it.
        generation++
        intentionalStop = true
        handshakeJob?.cancel()
        handshakeJob = null
        reconnectJob?.cancel()
        reconnectJob = null
        watchdogJob?.cancel()
        watchdogJob = null
        connection = null
        qwenCurrentInstructions = null
        contextTracker.reset()
        captureStarted = false
        modelSpeaking = false
        activeCapture?.runCatching {
            stop()
            release()
        }
        activeCapture = null
        activePlayback?.runCatching { release() }
        activePlayback = null
        val socket = activeSocket
        activeSocket = null
        runCatching { socket?.close() }
        if (resetToIdle) mutableState.value = VoiceAssistantState.Idle
    }

    private fun failWith(gen: Int, kind: VoiceAssistantState.ErrorKind, detail: String?) {
        if (gen != generation) return
        stopInternal(resetToIdle = false)
        mutableState.value = VoiceAssistantState.Error(kind, detail)
    }

    private fun updateSpeaking(speaking: Boolean) {
        modelSpeaking = speaking
        if (speaking) armTurnWatchdog() else cancelWatchdog()
        val cur = mutableState.value
        if (cur is VoiceAssistantState.Connected && cur.modelSpeaking != speaking) {
            mutableState.value = cur.copy(modelSpeaking = speaking)
        }
    }

    /** A `modelTurn` that never got its `turnComplete` must not keep the mic shut. */
    private fun armTurnWatchdog() {
        cancelWatchdog()
        val gen = generation
        val conn = connection ?: return
        watchdogJob = scope.launch {
            delay(VOICE_TURN_COMPLETE_WATCHDOG_MS)
            if (gen != generation || intentionalStop || connection !== conn || !modelSpeaking) return@launch
            updateSpeaking(false)
        }
    }

    private fun cancelWatchdog() {
        watchdogJob?.cancel()
        watchdogJob = null
    }

    /**
     * One frame to the live socket. A refused send drops the frame — the
     * transport keeps no queue, so a stalled socket cannot grow one.
     */
    private fun sendFrame(payload: String): Boolean {
        val socket = activeSocket ?: return false
        val sent = runCatching { socket.sendText(payload) }.getOrDefault(false)
        if (!sent) droppedFrames++
        return sent
    }

    /** Web `sendContextualUpdate`: joins the context silently; the model does not speak yet. */
    private fun sendSilentContext(backend: String, text: String) {
        if (backend == "gemini-live") {
            sendGeminiClientContent("[Context] $text", turnComplete = false)
        } else {
            updateQwenInstructions("[System Context Update] $text")
        }
    }

    /** Web `reportTextUpdate` → `sendTextMessage`: the assistant speaks this turn. */
    private fun announce(text: String) {
        val current = connection ?: return
        if (!current.ready || intentionalStop) return
        if (current.plan.backend == "gemini-live") {
            sendGeminiClientContent(text, turnComplete = true)
        } else {
            sendQwenTextMessage(text)
        }
    }

    private fun sendGeminiClientContent(text: String, turnComplete: Boolean) {
        val payload = buildJsonObject {
            put(
                "clientContent",
                buildJsonObject {
                    put(
                        "turns",
                        buildJsonArray {
                            add(
                                buildJsonObject {
                                    put("role", JsonPrimitive("user"))
                                    put(
                                        "parts",
                                        buildJsonArray {
                                            add(buildJsonObject { put("text", JsonPrimitive(text)) })
                                        },
                                    )
                                },
                            )
                        },
                    )
                    put("turnComplete", JsonPrimitive(turnComplete))
                },
            )
        }
        sendFrame(payload.toString())
    }

    private fun sendQwenTextMessage(text: String) {
        sendQwenEvent(
            "conversation.item.create",
            buildJsonObject {
                put(
                    "item",
                    buildJsonObject {
                        put("type", JsonPrimitive("message"))
                        put("role", JsonPrimitive("user"))
                        put(
                            "content",
                            buildJsonArray {
                                add(
                                    buildJsonObject {
                                        put("type", JsonPrimitive("input_text"))
                                        put("text", JsonPrimitive(text))
                                    },
                                )
                            },
                        )
                    },
                )
            },
        )
        sendQwenEvent("response.create", buildJsonObject {})
    }

    /**
     * Web `sendContextualUpdate`: more session context for a running Qwen
     * session, joined onto the instructions it already has. Silent — no
     * `response.create`, so the model does not speak until addressed.
     */
    internal fun sendQwenContextualUpdate(update: String) {
        updateQwenInstructions("[System Context Update] $update")
    }

    /** Web `QwenVoiceSessionImpl.updateInstructions`: accumulate onto the base; the hub filter passes instruction-only session.update frames. */
    private fun updateQwenInstructions(update: String) {
        val base = qwenCurrentInstructions ?: return
        val next = "$base\n\n$update"
        qwenCurrentInstructions = next
        sendQwenEvent(
            "session.update",
            buildJsonObject {
                put("session", buildJsonObject { put("instructions", JsonPrimitive(next)) })
            },
        )
    }

    private fun sendQwenEvent(type: String, fields: JsonObject) {
        val payload = buildJsonObject {
            put("event_id", JsonPrimitive("evt_${++eventSeq}"))
            put("type", JsonPrimitive(type))
            fields.forEach { (k, v) -> put(k, v) }
        }
        sendFrame(payload.toString())
    }

    private fun buildWsUrl(
        rawUrl: String,
        defaultPath: String,
        credential: String?,
        voiceId: String?,
        language: String?,
        systemPrompt: String? = null,
        affectiveDialog: Boolean = false,
    ): String {
        val base = baseUrlProvider().trimEnd('/')
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://")
        val path = if (rawUrl.startsWith("ws://") || rawUrl.startsWith("wss://")) {
            rawUrl
        } else {
            val clean = if (rawUrl.startsWith("/")) rawUrl else defaultPath
            "$base$clean"
        }
        val params = buildList {
            val tokenParam = "to" + "ken="
            if (!credential.isNullOrBlank() && !path.contains(tokenParam)) {
                add(tokenParam + URLEncoder.encode(credential, StandardCharsets.UTF_8.name()))
            }
            if (!voiceId.isNullOrBlank()) {
                add("voice=${URLEncoder.encode(voiceId, StandardCharsets.UTF_8.name())}")
            }
            if (!language.isNullOrBlank()) {
                add("language=${URLEncoder.encode(language, StandardCharsets.UTF_8.name())}")
            }
            // Base64url, so URLEncoder leaves it as it is; the hub decodes it (`decodeVoiceSystemPromptParam`).
            if (!systemPrompt.isNullOrBlank()) {
                add("systemPrompt=${URLEncoder.encode(systemPrompt, StandardCharsets.UTF_8.name())}")
            }
            // Web: the switch is only ever switched on by the URL, never off.
            if (affectiveDialog) add("affectiveDialog=1")
        }
        if (params.isEmpty()) return path
        val sep = if (path.contains("?")) "&" else "?"
        return "$path$sep${params.joinToString("&")}"
    }
}