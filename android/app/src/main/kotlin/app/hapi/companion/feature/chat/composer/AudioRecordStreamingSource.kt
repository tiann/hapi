package app.hapi.companion.feature.chat.composer

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/** Raw PCM16 mono @ 16 kHz — the `linear16/16000/1` contract every streaming provider pins. */
internal const val PCM_SAMPLE_RATE = 16_000

/**
 * Capture sources in the order the voice path prefers them (P6d): the call
 * source first so the platform's echo canceller / noise suppressor apply to a
 * duplex voice session, `VOICE_RECOGNITION` where a device refuses a duplex
 * source, and the plain mic last so dictation never loses its input.
 */
internal val PCM_SOURCE_PREFERENCE = intArrayOf(
    MediaRecorder.AudioSource.VOICE_COMMUNICATION,
    MediaRecorder.AudioSource.VOICE_RECOGNITION,
    MediaRecorder.AudioSource.MIC,
)

/**
 * One open microphone: the slice of [AudioRecord] the capture thread drives, so
 * the PCM path (threading, finalization, source fallback) is JVM-testable
 * while the Android effects stay on the production side of the seam.
 */
internal interface PcmRecorder {
    /** Fills [buffer]; the byte count read, 0 for nothing yet, < 0 for end/failure. */
    fun read(buffer: ByteArray): Int

    /** Stops the session (mic released to the system, effects disabled); the instance is still releasable. */
    fun stop()

    /** Releases the native session; idempotent. */
    fun release()
}

/** Opens a recorder, or null when this device/platform cannot give us one. */
internal fun interface PcmRecorderFactory {
    fun open(): PcmRecorder?
}

/**
 * Walks [sources] in preference order and keeps the first that opens:
 * `VOICE_COMMUNICATION` → `VOICE_RECOGNITION` → `MIC` (P6d platform fallback).
 */
internal class FallbackPcmRecorderFactory(
    private val sources: IntArray = PCM_SOURCE_PREFERENCE,
    private val open: (source: Int) -> PcmRecorder?,
) : PcmRecorderFactory {
    @Volatile var openedSource: Int? = null
        private set

    override fun open(): PcmRecorder? {
        for (source in sources) {
            val recorder = runCatching { open(source) }.getOrNull() ?: continue
            openedSource = source
            return recorder
        }
        return null
    }
}

/**
 * [StreamingAudioSource] over [AudioRecord]: raw PCM16 mono 16 kHz — the
 * `encoding=linear16&sample_rate=16000&channels=1` contract the deepgram
 * listen URL pins. Requires `RECORD_AUDIO`, granted before [startCapture].
 * Single-take like every other dictation seam.
 *
 * The source and its DSP are chosen for a duplex call (P6d): the call source
 * with AEC + noise suppression + AGC attached to the capture session, so the
 * model does not hear the phone's own speaker and the far end gets a level
 * that does not need shouting. [stopCapture] hands the mic back to the system
 * immediately (no foreground service ever holds it) and [release] closes the
 * session and its effects.
 */
internal class AudioRecordStreamingSource(
    private val recorderFactory: PcmRecorderFactory = FallbackPcmRecorderFactory { source -> openPcmRecorder(source) },
) : StreamingAudioSource {
    private val lock = Any()
    private var recorder: PcmRecorder? = null
    private var reader: Thread? = null

    @Volatile private var capturing = false

    /** Chunk size the reader polls at: 1_600 B = 50 ms of PCM16 mono @ 16 kHz. */
    private val chunkBytes: Int = 1_600

    override fun startCapture(onChunk: (ByteArray) -> Unit) {
        val record = synchronized(lock) {
            check(!capturing) { "capture already in progress" }
            // A take that was stopped but never released is closed here, so a restart never
            // leaves a second session open on the microphone.
            recorder?.let { runCatching { it.release() } }
            recorder = null
            val opened = recorderFactory.open() ?: throw IllegalStateException("microphone unavailable")
            recorder = opened
            capturing = true
            opened
        }
        // 1_600 bytes = 50 ms of PCM16 mono @ 16 kHz — short enough that the
        // bounded join in stopCapture stays snappy.
        reader = thread(name = "dictation-pcm") {
            val buffer = ByteArray(chunkBytes)
            while (capturing) {
                val read = record.read(buffer)
                if (read > 0) onChunk(buffer.copyOf(read)) else if (read < 0) break
            }
        }
    }

    override fun stopCapture() {
        val toJoin: Thread?
        synchronized(lock) {
            if (!capturing) return
            capturing = false
            toJoin = reader
            reader = null
            // Handing the mic back here (not only in release) is what makes a
            // blocked read return and what keeps a stopped session from
            // holding the microphone while the socket unwinds.
            recorder?.let { runCatching { it.stop() } }
        }
        // Joins the reader so the last in-flight chunk is delivered before
        // this returns (the seam's Finalize-ordering contract). A blocked
        // read wakes within one 50 ms chunk.
        toJoin?.join(STOP_JOIN_TIMEOUT_MS)
    }

    override fun release() {
        stopCapture()
        val toRelease = synchronized(lock) {
            recorder.also { recorder = null }
        }
        toRelease?.let { runCatching { it.release() } }
    }

    private companion object {
        const val CHANNEL_MASK = AudioFormat.CHANNEL_IN_MONO
        const val ENCODING = AudioFormat.ENCODING_PCM_16BIT

        /** Upper bound on the final join: a wedged native read must not hang the caller. */
        const val STOP_JOIN_TIMEOUT_MS = 1_000L
    }
}

/**
 * Opens [AudioRecord] on [source] at the pinned PCM16/16 kHz format and attaches
 * the capture-session effects. Returns null when the platform refuses the source
 * or the format (the caller then tries the next preference).
 */
@SuppressLint("MissingPermission") // RECORD_AUDIO is requested by the composer before start.
internal fun openPcmRecorder(source: Int): PcmRecorder? {
    val bufferBytes = AudioRecord.getMinBufferSize(PCM_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        .coerceAtLeast(4_096)
    val record = AudioRecord(source, PCM_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferBytes)
    if (record.state != AudioRecord.STATE_INITIALIZED) {
        runCatching { record.release() }
        return null
    }
    val effects = attachCaptureEffects(record.audioSessionId)
    runCatching { record.startRecording() }
    if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
        effects.forEach(::closeEffect)
        runCatching { record.release() }
        return null
    }
    return AndroidPcmRecorder(record, effects)
}

private class AndroidPcmRecorder(
    private val record: AudioRecord,
    private val effects: List<AudioEffect>,
) : PcmRecorder {
    private val closed = AtomicBoolean(false)

    override fun read(buffer: ByteArray): Int = record.read(buffer, 0, buffer.size)

    override fun stop() {
        runCatching { record.stop() }
        effects.forEach(::closeEffect)
    }

    override fun release() {
        if (!closed.compareAndSet(false, true)) return
        runCatching { record.stop() }
        runCatching { record.release() }
        effects.forEach(::closeEffect)
    }
}

/**
 * Echo cancellation, noise suppression and automatic gain control on the
 * capture session (API 26+; each one is skipped when the device lacks it).
 * AEC is the one that matters for a call: without it the model transcribes
 * its own TTS coming out of the loudspeaker.
 */
private fun attachCaptureEffects(audioSessionId: Int): List<AudioEffect> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return emptyList()
    if (audioSessionId == AudioRecord.ERROR || audioSessionId <= 0) return emptyList()
    val created = buildList {
        if (AcousticEchoCanceler.isAvailable()) {
            runCatching { AcousticEchoCanceler.create(audioSessionId) }.getOrNull()?.let(::add)
        }
        if (NoiseSuppressor.isAvailable()) {
            runCatching { NoiseSuppressor.create(audioSessionId) }.getOrNull()?.let(::add)
        }
        if (AutomaticGainControl.isAvailable()) {
            runCatching { AutomaticGainControl.create(audioSessionId) }.getOrNull()?.let(::add)
        }
    }
    created.forEach { effect -> runCatching { effect.enabled = true } }
    return created
}

private fun closeEffect(effect: AudioEffect) {
    runCatching { effect.setEnabled(false) }
    runCatching { effect.release() }
}
