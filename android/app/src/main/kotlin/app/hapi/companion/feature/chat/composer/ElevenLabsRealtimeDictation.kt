package app.hapi.companion.feature.chat.composer

import app.hapi.protocol.wire.ElevenLabsScribeAudioChunk
import app.hapi.protocol.wire.ElevenLabsScribeEvent
import java.io.IOException
import java.net.URLEncoder
import java.util.Base64
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

/** One ElevenLabs Scribe take, using the same PCM16 / 16 kHz / mono capture as Deepgram. */
internal class ElevenLabsRealtimeDictation(
    private val socketFactory: ProviderSocketFactory,
    private val audio: StreamingAudioSource,
) {
    suspend fun start(
        credential: String,
        language: String?,
        callbacks: RealtimeTranscriptionCallbacks,
    ): RealtimeTranscriptionSession = Session(audio, callbacks).connect(socketFactory, buildListenUrl(credential, language))

    internal companion object {
        const val MODEL = "scribe_v2_realtime"
        const val CONNECT_TIMEOUT_MS = 10_000L
        const val STOP_TIMEOUT_MS = 2_500L

        private val json = Json { ignoreUnknownKeys = true }
        private val errorTypes = setOf(
            "error", "auth_error", "quota_exceeded", "commit_throttled", "transcriber_error",
            "unaccepted_terms", "rate_limited", "input_error", "invalid_request", "queue_overflow",
            "resource_exhausted", "session_time_limit_exceeded", "chunk_size_exceeded", "insufficient_audio_activity",
        )

        internal fun buildListenUrl(credential: String, language: String?): String = buildString {
            append("wss://api.elevenlabs.io/v1/speech-to-text/realtime")
            append("?model_id=").append(MODEL)
            append("&commit_strategy=manual&audio_format=pcm_16000&num_channels=1")
            append('&').append("to" + "ken").append('=').append(URLEncoder.encode(credential, "UTF-8"))
            // Scribe takes ISO 639 codes, not the full locale stored by Hapi (e.g. zh-CN → zh).
            language?.trim()?.substringBefore('-')?.lowercase()?.takeIf { it.isNotEmpty() }?.let {
                append("&language_code=").append(URLEncoder.encode(it, "UTF-8"))
            }
        }

        private fun encodeChunk(pcm: ByteArray, commit: Boolean): String =
            json.encodeToString(ElevenLabsScribeAudioChunk(Base64.getEncoder().encodeToString(pcm), commit))
    }

    private class Session(
        private val audio: StreamingAudioSource,
        private val callbacks: RealtimeTranscriptionCallbacks,
    ) : RealtimeTranscriptionSession, ProviderSocketListener {
        private enum class Phase { Connecting, Recording, Stopping, Done }

        private val stateLock = Any()
        // Stop and release may come from different threads. Neither holds stateLock while
        // joining the audio reader, which must be allowed to flush its last chunk on stop.
        private val captureLock = Any()
        private val ready = CompletableDeferred<Unit>()
        private val finished = CompletableDeferred<Unit>()
        private var socket: ProviderSocket? = null
        private var startupError: Throwable? = null
        private var partial = ""
        @Volatile private var phase = Phase.Connecting

        suspend fun connect(factory: ProviderSocketFactory, url: String): Session {
            try {
                val transport = factory.open(url, this)
                socket = transport
                withTimeoutOrNull(CONNECT_TIMEOUT_MS) { ready.await() }
                    ?: throw IOException("ElevenLabs realtime connection timed out")
                synchronized(stateLock) {
                    // A close or auth error may have followed session_started before we resumed.
                    startupError?.let { throw it }
                    if (!transport.isOpen) throw IOException("ElevenLabs realtime transcription disconnected")
                    audio.startCapture { pcm ->
                        if (phase != Phase.Done && transport.isOpen && pcm.isNotEmpty()) {
                            transport.send(encodeChunk(pcm, commit = false))
                        }
                    }
                    phase = Phase.Recording
                    callbacks.onConnected()
                }
                return this
            } catch (error: Exception) {
                cancel()
                throw error
            }
        }

        override fun onOpen() = Unit // Wait for Scribe's session_started, not just the WS upgrade.

        override fun onMessage(text: String) {
            val event = try {
                json.decodeFromString<ElevenLabsScribeEvent>(text)
            } catch (_: SerializationException) {
                return
            }
            when (event.messageType) {
                "session_started" -> ready.complete(Unit)
                "partial_transcript" -> {
                    val preview = event.text ?: return
                    synchronized(stateLock) {
                        if (phase == Phase.Recording || phase == Phase.Stopping) {
                            partial = preview
                            callbacks.onPartial(preview)
                        }
                    }
                }
                "committed_transcript" -> event.text?.let(::finish)
                in errorTypes -> fail(IOException(
                    event.error?.takeUnless { it.isBlank() }
                        ?: "ElevenLabs realtime transcription failed (${event.messageType})",
                ))
            }
        }

        override fun onClosed() = fail(
            IOException("ElevenLabs realtime transcription disconnected"),
            usePartialWhileStopping = true,
        )

        override fun onFailure(error: Throwable) = fail(error)

        override suspend fun stop() {
            val startedStopping = synchronized(stateLock) {
                if (phase == Phase.Recording) {
                    phase = Phase.Stopping
                    true
                } else {
                    false
                }
            }
            if (!startedStopping) {
                if (phase == Phase.Done) finished.await()
                return
            }
            try {
                synchronized(captureLock) { if (phase == Phase.Stopping) audio.stopCapture() }
                val transport = checkNotNull(socket)
                if (phase == Phase.Stopping) {
                    // Scribe commit() is another input_audio_chunk with an empty payload.
                    // Send it after stopCapture, which flushes any in-flight audio.
                    if (transport.isOpen) transport.send(encodeChunk(byteArrayOf(), commit = true)) else finish()
                }
                if (withTimeoutOrNull(STOP_TIMEOUT_MS) { finished.await() } == null) {
                    finish()
                    finished.await()
                }
            } catch (cancellation: CancellationException) {
                cancel()
                throw cancellation
            } catch (error: Exception) {
                fail(error)
                finished.await()
            }
        }

        override fun cancel() {
            synchronized(stateLock) {
                if (phase == Phase.Done) return
                phase = Phase.Done
            }
            settle()
        }

        private fun finish(text: String? = null) {
            val finalText = synchronized(stateLock) {
                if (phase != Phase.Recording && phase != Phase.Stopping) return
                phase = Phase.Done
                text ?: partial
            }
            settle { callbacks.onFinal(finalText) }
        }

        private fun fail(error: Throwable, usePartialWhileStopping: Boolean = false) {
            val fallback = synchronized(stateLock) {
                when (phase) {
                    Phase.Connecting -> {
                        if (startupError == null) startupError = error
                        ready.completeExceptionally(error)
                        return
                    }
                    Phase.Done -> return
                    Phase.Recording, Phase.Stopping -> {
                        val bestEffort = partial.takeIf { phase == Phase.Stopping && usePartialWhileStopping }
                        phase = Phase.Done
                        bestEffort
                    }
                }
            }
            settle { if (fallback != null) callbacks.onFinal(fallback) else callbacks.onError(error) }
        }

        /** Called once, after leaving stateLock and claiming the terminal phase. */
        private fun settle(notify: () -> Unit = {}) {
            try {
                synchronized(captureLock) { runCatching { audio.release() } }
                runCatching { socket?.close() }
                notify()
            } finally {
                finished.complete(Unit)
            }
        }
    }
}
