package app.hapi.companion.feature.chat.voice

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import java.util.Base64
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.thread

/** PCM the realtime models stream back: 24 kHz mono at 16 bits (Gemini Live / Qwen realtime). */
internal const val VOICE_PLAYBACK_SAMPLE_RATE = 24_000

/**
 * The slice of [AudioTrack] the playback worker drives. Named so the queue,
 * the jitter buffer and the enqueue/release race are JVM-testable without a
 * device (the production side is [AndroidPcmSink]).
 */
internal interface PcmSink {
    fun play()
    fun write(bytes: ByteArray): Int
    fun pause()
    fun flush()
    fun stop()
    fun release()
}

internal fun interface PcmSinkFactory {
    fun open(): PcmSink
}

/** [AudioTrack] in `USAGE_VOICE_COMMUNICATION` — the stream the call route applies to. */
internal class AndroidPcmSink private constructor(private val track: AudioTrack) : PcmSink {
    override fun play() = track.play()

    override fun write(bytes: ByteArray): Int = track.write(bytes, 0, bytes.size)

    override fun pause() = track.pause()

    override fun flush() = track.flush()

    override fun stop() = track.stop()

    override fun release() = track.release()

    companion object {
        fun open(sampleRate: Int = VOICE_PLAYBACK_SAMPLE_RATE): PcmSink {
            val minBuffer = AudioTrack.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
            ).coerceAtLeast(8_192)
            val track = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        // Call-shaped so the voice route ([VoiceAudioRoute]) decides where it
                        // comes out; on Android that is the speaker while we own the call.
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build(),
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build(),
                )
                .setBufferSizeInBytes(minBuffer)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
            return AndroidPcmSink(track)
        }
    }
}

/**
 * The playback side of a voice call (P6d): base64 PCM deltas arrive from the
 * socket thread, a single worker writes them to the [AudioTrack] in order, and
 * a small jitter buffer absorbs the model's uneven delta cadence before the
 * first write.
 *
 * Threading contract — three seams, each with its own lock so none of them is
 * ever held across another:
 *  - [lock] guards the queue, the sink reference and [released];
 *  - [writeLock] serializes sink writes against sink lifecycle calls
 *    (flush/stop/release), so [release] never yanks the track out from under a
 *    parked `write`;
 *  - the worker never calls user code under [lock] (`onChunk`-style callbacks
 *    do not exist here, but `AudioTrack.write` blocks).
 * [enqueueBase64] and [release] are safe to call from any thread, in any order;
 * a late delta after [release] is dropped, and [release] is idempotent.
 */
internal class AudioTrackVoicePcmPlayback(
    private val sinkFactory: PcmSinkFactory = PcmSinkFactory { AndroidPcmSink.open() },
    /** Chunks buffered before the first write: two deltas of slack, ~20–100 ms. */
    private val prebufferChunks: Int = 2,
    /** Upper bound on buffered audio; beyond it the oldest chunks are dropped (latency over fidelity). */
    private val maxBufferedChunks: Int = 64,
) : VoicePcmPlayback {
    private val lock = ReentrantLock()
    private val buffered = lock.newCondition()
    private val writeLock = ReentrantLock()

    private val queue = ArrayDeque<ByteArray>()
    private var sink: PcmSink? = null
    private var worker: Thread? = null

    /** Set once the jitter buffer has primed: from then on a single delta is enough to write. */
    private var primed = false

    @Volatile private var released = false

    /** Buffered chunks, for the concurrency tests' bounds assertions. */
    internal val bufferedChunks: Int
        get() {
            lock.lock()
            try {
                return queue.size
            } finally {
                lock.unlock()
            }
        }

    override fun enqueueBase64(base64Pcm: String) {
        if (released || base64Pcm.isBlank()) return
        val bytes = runCatching { Base64.getDecoder().decode(base64Pcm) }.getOrNull() ?: return
        if (bytes.isEmpty()) return
        ensureStarted()
        lock.lock()
        try {
            if (released) return
            queue.addLast(bytes)
            while (queue.size > maxBufferedChunks) queue.removeFirst()
            buffered.signalAll()
        } finally {
            lock.unlock()
        }
    }

    override fun clear() {
        val opened: PcmSink?
        lock.lock()
        try {
            queue.clear()
            // An interruption resets the jitter buffer: the next turn primes again.
            primed = false
            opened = sink
        } finally {
            lock.unlock()
        }
        opened ?: return
        // A write parked on a full track buffer holds the lock for as long as the buffer
        // takes to drain; giving up on it costs nothing, the queue is cleared either way.
        if (!writeLock.tryLock(CONTROL_LOCK_WAIT_MS, TimeUnit.MILLISECONDS)) return
        try {
            if (released) return
            // Interruption drops what is already in the track's own buffer, then the
            // worker resumes on the next delta.
            runCatching {
                opened.pause()
                opened.flush()
                opened.play()
            }
        } finally {
            writeLock.unlock()
        }
    }

    override fun release() {
        val opened: PcmSink?
        val workerThread: Thread?
        lock.lock()
        try {
            if (released) return
            released = true
            queue.clear()
            buffered.signalAll()
            opened = sink
            sink = null
            workerThread = worker
            worker = null
        } finally {
            lock.unlock()
        }
        // Order matters: stop() unparks a write that is waiting on a full track buffer,
        // join() proves the worker left the sink, and only then is the track released.
        opened?.let { runCatching { it.stop() } }
        workerThread?.join(RELEASE_JOIN_MS)
        if (opened != null) {
            // A wedged native write must not keep the track alive past the join timeout:
            // release it with the lock when we can, without it when we cannot.
            val locked = writeLock.tryLock(RELEASE_JOIN_MS, TimeUnit.MILLISECONDS)
            try {
                runCatching { opened.release() }
            } finally {
                if (locked) writeLock.unlock()
            }
        }
    }

    private fun ensureStarted() {
        lock.lock()
        try {
            if (sink != null || released) return
            val opened = sinkFactory.open()
            sink = opened
            runCatching { opened.play() }
            worker = thread(name = "voice-assistant-pcm-out") { drain(opened) }
        } finally {
            lock.unlock()
        }
    }

    /** Writes queued deltas until [release]; the sink belongs to the worker until then. */
    private fun drain(opened: PcmSink) {
        while (true) {
            val chunk = takeChunk() ?: return
            if (chunk.isEmpty()) continue
            writeLock.lock()
            try {
                if (released) return
                runCatching { opened.write(chunk) }
            } finally {
                writeLock.unlock()
            }
        }
    }

    /**
     * Blocks until the jitter buffer is worth starting on: [prebufferChunks] before the
     * first write, then a single delta at a time (a trickle that ended on one delta must
     * still be heard). Null once released.
     */
    private fun takeChunk(): ByteArray? {
        lock.lock()
        try {
            while (!released && queue.size < if (primed) 1 else prebufferChunks) buffered.await()
            if (released) return null
            primed = true
            return queue.removeFirstOrNull()
        } finally {
            lock.unlock()
        }
    }

    private companion object {
        /** Bound on the final join: a wedged native write must not hang the caller. */
        const val RELEASE_JOIN_MS = 1_000L

        /** How long [clear] waits for a parked write before leaving the flush to the next delta. */
        const val CONTROL_LOCK_WAIT_MS = 250L
    }
}
