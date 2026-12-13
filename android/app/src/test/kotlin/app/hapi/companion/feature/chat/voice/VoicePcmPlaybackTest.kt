package app.hapi.companion.feature.chat.voice

import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The playback worker, its jitter buffer and the enqueue/release race, without
 * an audio device: [PcmSink] is the seam, so the AudioTrack is scripted here
 * (that the sound actually comes out of the loudspeaker is a device item, see
 * the P6d report).
 */
class VoicePcmPlaybackTest {
    private class ScriptedSink : PcmSink {
        val written = CopyOnWriteArrayList<ByteArray>()
        val plays = AtomicInteger()
        val pauses = AtomicInteger()
        val flushes = AtomicInteger()
        val stops = AtomicInteger()
        val releases = AtomicInteger()
        val writesAfterRelease = AtomicInteger()

        @Volatile private var released = false

        /** Parks every write, as a full AudioTrack buffer does. */
        @Volatile var writeGate: CountDownLatch? = null

        /** True while a write sits parked — the state a release has to unblock. */
        @Volatile var parked = false

        override fun play() {
            plays.incrementAndGet()
        }

        override fun write(bytes: ByteArray): Int {
            val gate = writeGate
            if (gate != null) {
                parked = true
                gate.await(5, TimeUnit.SECONDS)
                parked = false
            }
            if (released) writesAfterRelease.incrementAndGet()
            written.add(bytes)
            return bytes.size
        }

        override fun pause() {
            pauses.incrementAndGet()
        }

        override fun flush() {
            flushes.incrementAndGet()
        }

        /** A stop unparks a write waiting on a full buffer, as `AudioTrack.stop` does. */
        override fun stop() {
            stops.incrementAndGet()
            writeGate?.countDown()
        }

        override fun release() {
            releases.incrementAndGet()
            released = true
            writeGate?.countDown()
        }
    }

    private fun pcm(vararg values: Int): String =
        Base64.getEncoder().encodeToString(ByteArray(values.size) { (values[it] and 0xFF).toByte() })

    @Test
    fun `holds a jitter buffer before the first write, then writes in order`() {
        val sink = ScriptedSink()
        val playback = AudioTrackVoicePcmPlayback({ sink }, prebufferChunks = 2)
        playback.enqueueBase64(pcm(1))
        // One delta alone must not start the track: the buffer waits for a second.
        assertEquals(0, sink.written.size)
        playback.enqueueBase64(pcm(2))
        playback.enqueueBase64(pcm(3))
        waitUntil("three deltas reach the sink") { sink.written.size >= 3 }
        assertEquals(listOf<Byte>(1, 2, 3), sink.written.take(3).map { it[0] })
        assertEquals(1, sink.plays.get())
        playback.release()
    }

    @Test
    fun `buffered audio is capped by dropping the oldest deltas`() {
        val sink = ScriptedSink().apply { writeGate = CountDownLatch(1) }
        val playback = AudioTrackVoicePcmPlayback({ sink }, prebufferChunks = 2, maxBufferedChunks = 8)
        repeat(200) { playback.enqueueBase64(pcm(it % 250)) }
        assertTrue(playback.bufferedChunks <= 8, "buffered=${playback.bufferedChunks}")
        // The gate opens at release's stop(); nothing queued may overflow the cap before then.
        sink.stop()
        playback.release()
        assertTrue(playback.bufferedChunks == 0)
        assertEquals(1, sink.releases.get())
    }

    @Test
    fun `clear drops what is queued and flushes the track`() {
        val sink = ScriptedSink()
        val playback = AudioTrackVoicePcmPlayback({ sink }, prebufferChunks = 2)
        repeat(10) { playback.enqueueBase64(pcm(it)) }
        playback.clear()
        assertEquals(0, playback.bufferedChunks)
        assertEquals(1, sink.pauses.get())
        assertEquals(1, sink.flushes.get())
        assertEquals(2, sink.plays.get(), "clear resumes playback after the flush")
        playback.release()
    }

    @Test
    fun `a delta that is not base64 is ignored, not a crash`() {
        val sink = ScriptedSink()
        val playback = AudioTrackVoicePcmPlayback({ sink })
        playback.enqueueBase64("not base64!!!")
        playback.enqueueBase64("")
        assertEquals(0, sink.plays.get())
        playback.release()
    }

    @Test
    fun `enqueue after release is dropped`() {
        val sink = ScriptedSink()
        val playback = AudioTrackVoicePcmPlayback({ sink })
        playback.release()
        playback.enqueueBase64(pcm(1))
        playback.enqueueBase64(pcm(2))
        assertEquals(0, sink.written.size)
        assertEquals(0, sink.plays.get(), "a released playback never opens a track")
    }

    @Test
    fun `release is idempotent`() {
        val sink = ScriptedSink()
        val playback = AudioTrackVoicePcmPlayback({ sink }, prebufferChunks = 2)
        playback.enqueueBase64(pcm(1))
        playback.enqueueBase64(pcm(2))
        waitUntil("the first write lands") { sink.written.isNotEmpty() }
        playback.release()
        playback.release()
        assertEquals(1, sink.releases.get())
    }

    @Test
    fun `release unparks a write instead of hanging on a full track buffer`() {
        val gate = CountDownLatch(1)
        val sink = ScriptedSink().apply { writeGate = gate }
        val playback = AudioTrackVoicePcmPlayback({ sink }, prebufferChunks = 2)
        repeat(4) { playback.enqueueBase64(pcm(it)) }
        waitUntil("the worker parks inside write") { sink.parked }
        val released = CountDownLatch(1)
        Thread { playback.release(); released.countDown() }.start()
        assertTrue(released.await(5, TimeUnit.SECONDS), "release returned although a write was parked")
        assertEquals(1, sink.releases.get())
        assertEquals(1, sink.stops.get())
    }

    @Test
    fun `enqueue and release racing from many threads never writes after release`() {
        repeat(20) { round ->
            val sink = ScriptedSink()
            val playback = AudioTrackVoicePcmPlayback({ sink }, prebufferChunks = 2)
            val start = CountDownLatch(1)
            val threads = (0 until 8).map { index ->
                Thread {
                    start.await()
                    repeat(25) { n ->
                        if (index == 0 && n == 12) playback.release() else playback.enqueueBase64(pcm(round + n))
                    }
                }.apply { start() }
            }
            threads.forEach { thread ->
                start.countDown()
                thread.join(5_000)
            }
            playback.release()
            assertEquals(1, sink.releases.get(), "round $round: the track is released once")
            assertEquals(0, sink.writesAfterRelease.get(), "round $round: no write after release")
        }
    }

    private fun waitUntil(what: String, timeoutMs: Long = 3_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(2)
        }
        fail("timed out waiting until $what")
    }
}
