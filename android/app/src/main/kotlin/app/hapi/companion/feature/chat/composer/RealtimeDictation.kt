package app.hapi.companion.feature.chat.composer

import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.TranscriptionProviderInfo
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString

/**
 * Streaming-dictation event model (web `realtimeTranscription.ts`
 * `RealtimeTranscriptionCallbacks`): [onPartial] carries the running
 * joined preview (committed + interim), [onFinal] the settled transcript
 * of the whole take.
 */
interface RealtimeTranscriptionCallbacks {
    /** Transport + capture are up; the take is live. */
    fun onConnected()

    /** Running preview — committed finals plus the current interim hypothesis. */
    fun onPartial(text: String)

    /** The take settled; [text] is the full transcript. Fired at most once. */
    fun onFinal(text: String)

    /** The session died (transport, provider, or stop error). Terminal. */
    fun onError(error: Throwable)
}

/** A live streaming session (web `RealtimeTranscriptionSession`). */
interface RealtimeTranscriptionSession {
    /**
     * Flush the take: suspends until the final transcript lands (or the
     * provider gives up, bounded by a short timeout) and [RealtimeTranscriptionCallbacks.onFinal]
     * / [RealtimeTranscriptionCallbacks.onError] has fired. A no-op once finished or already stopping.
     */
    suspend fun stop()

    /** Abandon the take — stop everything, emit no final transcript. */
    fun cancel()
}

/**
 * Provider ids driven by [ProductionRealtimeDictationEngine]. Server capabilities alone do not
 * enable a native mode: settings and the controller also require a matching Android adapter.
 *
 * OpenAI protocol spike — pending end-to-end verification, standard only on Android:
 * the hub mints a `type=transcription` short-lived credential for `gpt-live-transcribe`, with
 * `turn_detection=null`. The web path uses that credential with the `/v1/realtime/calls` SDP exchange
 * and the `oai-events` data channel. The WebSocket candidate would use an HTTP auth header (not
 * Deepgram's subprotocol), `input_audio_buffer.append` with base64 audio, and a nonempty buffer
 * before `input_audio_buffer.commit`. The upstream Realtime schema specifies 24 kHz for PCM,
 * so the existing 16 kHz capture is not a drop-in. Verify the actual WS handshake with the hub
 * credential, session readiness, transcription delta/completed and errors before enabling it.
 * The web WebRTC path does not establish WebSocket compatibility.
 */
val PRODUCTION_REALTIME_PROVIDERS: Set<String> = setOf("deepgram", "elevenlabs")

/** Keep the hub's ordering while removing modes not usable by this Android client. */
internal fun availableDictationProviders(
    providers: List<TranscriptionProviderInfo>,
    realtimeProviders: Set<String>,
): List<TranscriptionProviderInfo> = providers.mapNotNull { provider ->
    if (provider.id == "browser-local") return@mapNotNull null
    val modes = provider.modes.filter { mode ->
        mode == "standard" || (mode == "realtime" && provider.id in realtimeProviders)
    }.distinct()
    provider.copy(modes = modes).takeIf { modes.isNotEmpty() }
}

/** A provider-capable streaming engine over the hub's advertised realtime ids. */
interface RealtimeDictationEngine {
    val supportedProviders: Set<String>

    /**
     * Opens the transport and starts capture before returning. Establishment failures throw;
     * once connected, session outcomes arrive through [callbacks].
     */
    suspend fun start(
        provider: String,
        language: String?,
        callbacks: RealtimeTranscriptionCallbacks,
    ): RealtimeTranscriptionSession
}

/** Requests a fresh provider token and dispatches each take to its own protocol adapter. */
internal class ProductionRealtimeDictationEngine(
    private val fetchCredential: suspend (provider: String, language: String?) -> String,
    private val socketFactory: ProviderSocketFactory,
    private val audioFactory: () -> StreamingAudioSource,
) : RealtimeDictationEngine {
    constructor(api: HapiApi, socketFactory: ProviderSocketFactory, audioFactory: () -> StreamingAudioSource) : this(
        fetchCredential = { provider, language -> api.fetchRealtimeTranscriptionToken(provider, language).token },
        socketFactory = socketFactory,
        audioFactory = audioFactory,
    )

    override val supportedProviders: Set<String> = PRODUCTION_REALTIME_PROVIDERS

    override suspend fun start(
        provider: String,
        language: String?,
        callbacks: RealtimeTranscriptionCallbacks,
    ): RealtimeTranscriptionSession {
        require(provider in supportedProviders) { "Unsupported realtime dictation provider: $provider" }
        val credential = fetchCredential(provider, language)
        return when (provider) {
            "deepgram" -> DeepgramRealtimeDictation(socketFactory, audioFactory()).start(
                getToken = { credential }, language = language, callbacks = callbacks,
            )
            "elevenlabs" -> ElevenLabsRealtimeDictation(socketFactory, audioFactory()).start(credential, language, callbacks)
            else -> error("Missing realtime dictation adapter for $provider")
        }
    }
}

/** Keeps the existing navigation holder's construction site while it owns this engine. */
internal typealias DeepgramRealtimeDictationEngine = ProductionRealtimeDictationEngine

/** Events from one provider websocket. */
interface ProviderSocketListener {
    fun onOpen()
    fun onMessage(text: String)

    /** Closed cleanly (or by our own close). */
    fun onClosed()

    /** Transport-level failure. */
    fun onFailure(error: Throwable)
}

/** Seam over one provider websocket (production: OkHttp; tests: scripted). */
interface ProviderSocket {
    val isOpen: Boolean
    fun send(text: String)
    fun send(bytes: ByteArray)
    fun close()
}

/** Seam over websocket construction (keeps engine logic JVM-testable). */
interface ProviderSocketFactory {
    /** Deepgram presents the auth value in its websocket subprotocol. */
    fun open(url: String, authValue: String, listener: ProviderSocketListener): ProviderSocket

    /** ElevenLabs authenticates in [url], with no WebSocket subprotocol. */
    fun open(url: String, listener: ProviderSocketListener): ProviderSocket =
        throw UnsupportedOperationException("This socket factory requires an auth subprotocol")
}

/** Production websocket seam over OkHttp. */
internal class OkHttpProviderSocketFactory(private val client: OkHttpClient) : ProviderSocketFactory {
    override fun open(url: String, authValue: String, listener: ProviderSocketListener): ProviderSocket =
        openSocket(url, authValue, listener)

    override fun open(url: String, listener: ProviderSocketListener): ProviderSocket =
        openSocket(url, authValue = null, listener = listener)

    private fun openSocket(url: String, authValue: String?, listener: ProviderSocketListener): ProviderSocket {
        val socket = OkHttpProviderSocket()
        val request = Request.Builder().url(url).apply {
            if (authValue != null) header("Sec-WebSocket-Protocol", "bear" + "er, $authValue")
        }.build()
        val webSocket = client.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (socket.markOpen(webSocket)) listener.onOpen()
                }

                override fun onMessage(webSocket: WebSocket, text: String) = listener.onMessage(text)

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    socket.markClosed()
                    // Acknowledge server-initiated close so OkHttp reaches onClosed.
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    socket.markClosed()
                    listener.onClosed()
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    socket.markClosed()
                    listener.onFailure(t)
                }
            },
        )
        socket.attach(webSocket)
        return socket
    }
}

/** Tracks openness and can abort a handshake when its engine times out. */
private class OkHttpProviderSocket : ProviderSocket {
    private enum class State { Connecting, Open, Closed }

    @Volatile private var webSocket: WebSocket? = null
    @Volatile private var state = State.Connecting

    fun attach(webSocket: WebSocket) { this.webSocket = webSocket }

    @Synchronized
    fun markOpen(webSocket: WebSocket): Boolean {
        if (state != State.Connecting) return false
        attach(webSocket)
        state = State.Open
        return true
    }

    @Synchronized
    fun markClosed() { state = State.Closed }

    override val isOpen: Boolean get() = state == State.Open
    override fun send(text: String) { webSocket?.send(text) }
    override fun send(bytes: ByteArray) { webSocket?.send(bytes.toByteString()) }

    @Synchronized
    override fun close() {
        val previous = state
        state = State.Closed
        when (previous) {
            State.Connecting -> webSocket?.cancel()
            State.Open -> webSocket?.close(1000, null)
            State.Closed -> Unit
        }
    }
}

/**
 * Seam over streaming mic capture (production: AudioRecord PCM16, 16 kHz mono; tests:
 * scripted chunks). [startCapture] begins delivering chunks to `onChunk`;
 * after [stopCapture] returns no further chunks are delivered (any final
 * chunk is flushed synchronously before it returns). [release] stops any
 * active capture and frees the microphone; the whole seam is single-take.
 */
interface StreamingAudioSource {
    fun startCapture(onChunk: (ByteArray) -> Unit)
    fun stopCapture()
    fun release()
}
