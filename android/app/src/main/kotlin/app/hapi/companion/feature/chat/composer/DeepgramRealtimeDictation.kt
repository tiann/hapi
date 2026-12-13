@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.chat.composer

import java.io.IOException
import java.net.URLEncoder
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.selects.select
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull

/**
 * Web `joinTranscriptParts`: trim each part, drop empties, join with single
 * spaces — the preview string both the interim flow and the final flush use.
 */
internal fun joinTranscriptParts(vararg parts: String): String =
    parts.map { it.trim() }.filter { it.isNotEmpty() }.joinToString(" ")

/**
 * Pure deepgram streaming logic (web `startDeepgramRealtimeTranscription`),
 * wedged over two seams: a websocket ([ProviderSocketFactory]) and streaming
 * mic capture ([StreamingAudioSource]). JVM-testable end to end.
 *
 * Differences from the web, both pinned by the platform: audio is PCM16 mono
 * 16 kHz (`linear16` query params + [AudioRecordStreamingSource]) instead of
 * webm/opus, and the bearer subprotocol rides the
 * `Sec-WebSocket-Protocol` header ([OkHttpProviderSocketFactory]).
 */
internal class DeepgramRealtimeDictation(
    private val socketFactory: ProviderSocketFactory,
    private val audio: StreamingAudioSource,
) {
    suspend fun start(
        getToken: suspend () -> String,
        language: String?,
        callbacks: RealtimeTranscriptionCallbacks,
    ): RealtimeTranscriptionSession {
        val authValue = getToken()
        return Session(
            url = buildListenUrl(language),
            authValue = authValue,
            socketFactory = socketFactory,
            audio = audio,
            callbacks = callbacks,
        ).awaitConnected()
    }

    internal companion object {
        /** Web `DEEPGRAM_TRANSCRIPTION_MODEL`. */
        const val MODEL = "nova-3"
        const val CONNECT_TIMEOUT_MS = 10_000L

        /** Web stop-timeout: how long to wait for the finalized result. */
        const val STOP_TIMEOUT_MS = 2_500L

        internal fun buildListenUrl(language: String?): String = buildString {
            append("wss://api.deepgram.com/v1/listen")
            append("?model=").append(MODEL)
            append("&smart_format=true&interim_results=true&endpointing=false")
            append("&encoding=linear16&sample_rate=16000&channels=1")
            language?.let {
                append("&language=").append(URLEncoder.encode(it, "UTF-8"))
            }
        }
    }

    private class Session(
        private val url: String,
        private val authValue: String,
        private val socketFactory: ProviderSocketFactory,
        private val audio: StreamingAudioSource,
        private val callbacks: RealtimeTranscriptionCallbacks,
    ) : RealtimeTranscriptionSession {
        private val listener = object : ProviderSocketListener {
            override fun onOpen() { opened.complete(Unit) }

            override fun onMessage(text: String) = handle(text)

            override fun onClosed() = synchronized(this@Session) {
                if (!stopping) connectionLost(IOException("Deepgram realtime transcription disconnected"))
            }

            override fun onFailure(error: Throwable) = connectionLost(error)
        }

        private var socket: ProviderSocket? = null
        private val captureLock = Any()
        private val opened = CompletableDeferred<Unit>()
        private val connectFailure = CompletableDeferred<Throwable>()
        private val finishedSignal = CompletableDeferred<Unit>()

        @Volatile private var openedSocket = false
        @Volatile private var done = false
        @Volatile private var stopping = false
        @Volatile private var committed = ""
        @Volatile private var interim = ""

        /** Web connect await: open vs failure, 10 s cap; throws without callbacks. */
        suspend fun awaitConnected(): Session {
            try {
                val transport = socketFactory.open(url, authValue, listener)
                socket = transport
                val failure = withTimeout(CONNECT_TIMEOUT_MS) {
                    select<Throwable?> {
                        connectFailure.onAwait { it }
                        opened.onAwait { null }
                    }
                }
                if (failure != null) throw failure
                synchronized(this) {
                    if (connectFailure.isCompleted) throw connectFailure.getCompleted()
                    audio.startCapture { chunk -> if (!done && transport.isOpen) transport.send(chunk) }
                    openedSocket = true
                    callbacks.onConnected()
                }
                return this
            } catch (timeout: TimeoutCancellationException) {
                abandon()
                throw IOException("Deepgram realtime connection timed out", timeout)
            } catch (error: Exception) {
                abandon()
                throw error
            }
        }

        @Synchronized
        private fun connectionLost(error: Throwable) {
            if (openedSocket) fail(error) else connectFailure.complete(error)
        }

        override suspend fun stop() {
            synchronized(this) {
                if (done || stopping) return
                stopping = true
            }
            // Ordering contract: stopCapture flushes the final chunk before
            // returning, so Finalize lands after every audio byte (web sends
            // it from recorder.onstop).
            try {
                synchronized(captureLock) { if (!done) audio.stopCapture() }
                val transport = checkNotNull(socket)
                if (!transport.isOpen) {
                    finish(joinTranscriptParts(committed, interim))
                    return
                }
                if (done) {
                    finishedSignal.await()
                    return
                }
                transport.send("""{"type":"Finalize"}""")
                withTimeoutOrNull(STOP_TIMEOUT_MS) { finishedSignal.await() }
                    ?: finish(joinTranscriptParts(committed, interim))
            } catch (cancellation: CancellationException) {
                abandon()
                throw cancellation
            } catch (error: Exception) {
                fail(error)
            }
        }

        override fun cancel() = abandon()

        private fun handle(raw: String) {
            val event = runCatching { Json.parseToJsonElement(raw) }.getOrNull() as? JsonObject ?: return
            when (event.string("type")) {
                "Error" -> connectionLost(
                    RuntimeException(
                        event.string("description")?.takeIf { it.isNotEmpty() }
                            ?: "Deepgram realtime transcription failed",
                    ),
                )

                "Results" -> {
                    if (!openedSocket || done) return
                    val alternative = ((event["channel"] as? JsonObject)
                        ?.get("alternatives") as? JsonArray)
                        ?.firstOrNull() as? JsonObject
                    val transcript = (alternative?.get("transcript") as? JsonPrimitive)?.contentOrNull ?: ""
                    if (event.bool("is_final") == true) {
                        committed = joinTranscriptParts(committed, transcript)
                        interim = ""
                    } else {
                        interim = transcript
                    }
                    val current = joinTranscriptParts(committed, interim)
                    callbacks.onPartial(current)
                    if (stopping && event.bool("is_final") == true && event.bool("from_finalize") == true) {
                        finish(current)
                    }
                }
            }
        }

        @Synchronized
        private fun finish(text: String) {
            if (done) return
            done = true
            cleanup()
            try {
                callbacks.onFinal(text)
            } finally {
                finishedSignal.complete(Unit)
            }
        }

        @Synchronized
        private fun fail(error: Throwable) {
            if (done) return
            done = true
            cleanup()
            try {
                callbacks.onError(error)
            } finally {
                finishedSignal.complete(Unit)
            }
        }

        @Synchronized
        private fun abandon() {
            if (done) return
            done = true
            cleanup()
            finishedSignal.complete(Unit)
        }

        private fun cleanup() {
            synchronized(captureLock) { runCatching { audio.release() } }
            socket?.let { transport ->
                runCatching { if (transport.isOpen) transport.send("""{"type":"CloseStream"}""") }
                runCatching { transport.close() }
            }
        }

        private fun JsonObject.string(name: String): String? =
            (this[name] as? JsonPrimitive)?.contentOrNull

        private fun JsonObject.bool(name: String): Boolean? =
            (this[name] as? JsonPrimitive)?.booleanOrNull
    }
}
