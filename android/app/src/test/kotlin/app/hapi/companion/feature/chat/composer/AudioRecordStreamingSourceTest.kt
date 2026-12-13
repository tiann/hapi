package app.hapi.companion.feature.chat.composer

import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail

/**
 * The capture thread, the reader's finalization order and the source
 * preference ladder, without a microphone: [PcmRecorder] is the seam, so these
 * run on the JVM (the mic itself — AEC/NS/AGC audibly working, the speaker
 * route — is a device item, see the P6d report).
 */
class AudioRecordStreamingSourceTest {
    /** A recorder whose reads the test drives; counts the lifecycle calls that must happen once. */
    private class ScriptedRecorder(
        private val chunk: ByteArray = ByteArray(1_600) { 7 },
        /** Blocks every read until released, as a live mic does between chunks. */
        var gate: CountDownLatch? = null,
    ) : PcmRecorder {
        val stops = AtomicInteger()
        val releases = AtomicInteger()
        val reads = AtomicInteger()
        val closed = AtomicBoolean(false)

        @Volatile var failAfter = Int.MAX_VALUE

        override fun read(buffer: ByteArray): Int {
            gate?.await()
            if (reads.incrementAndGet() > failAfter) return -1
            if (closed.get()) return -1
            chunk.copyInto(buffer)
            return minOf(chunk.size, buffer.size)
        }

        override fun stop() {
            stops.incrementAndGet()
            closed.set(true)
        }

        override fun release() {
            releases.incrementAndGet()
        }
    }

    @Test
    fun `opens the call source first and keeps the 16 kHz PCM16 contract`() {
        val asked = mutableListOf<Int>()
        val recorder = ScriptedRecorder()
        val factory = FallbackPcmRecorderFactory { source ->
            asked += source
            recorder
        }
        assertEquals(recorder, factory.open())
        assertEquals(listOf(PCM_SOURCE_PREFERENCE.first()), asked)
        assertEquals(16_000, PCM_SAMPLE_RATE)
    }

    @Test
    fun `falls back through the source ladder when a source refuses to open`() {
        val asked = mutableListOf<Int>()
        val healthy = ScriptedRecorder()
        val factory = FallbackPcmRecorderFactory { source ->
            asked += source
            if (source == PCM_SOURCE_PREFERENCE[0]) null else healthy
        }
        assertEquals(healthy, factory.open())
        assertEquals(
            listOf(
                PCM_SOURCE_PREFERENCE[0],
                PCM_SOURCE_PREFERENCE[1],
            ),
            asked,
        )
        assertEquals(PCM_SOURCE_PREFERENCE[1], factory.openedSource)
    }

    @Test
    fun `a source that throws is treated as unavailable and the next one is tried`() {
        val asked = mutableListOf<Int>()
        val healthy = ScriptedRecorder()
        val factory = FallbackPcmRecorderFactory { source ->
            asked += source
            if (source == PCM_SOURCE_PREFERENCE[0]) error("no duplex capture") else healthy
        }
        assertEquals(healthy, factory.open())
        assertNull(FallbackPcmRecorderFactory { error("nothing opens") }.open())
        assertEquals(PCM_SOURCE_PREFERENCE.take(2), asked)
    }

    @Test
    fun `start delivers chunks and stop hands the mic back before returning`() {
        val recorder = ScriptedRecorder()
        val source = AudioRecordStreamingSource(FallbackPcmRecorderFactory { recorder })
        val chunks = AtomicInteger()
        source.startCapture { chunks.incrementAndGet() }
        waitUntil("capture produced a chunk") { chunks.get() > 0 }
        source.stopCapture()
        val afterStop = chunks.get()
        // Stopping the recorder is what releases the microphone to the system.
        assertEquals(1, recorder.stops.get())
        Thread.sleep(120)
        assertEquals(afterStop, chunks.get(), "no chunk may arrive after stopCapture returned")
        source.release()
        assertEquals(1, recorder.releases.get())
    }

    @Test
    fun `a second start while capturing is refused`() {
        val recorder = ScriptedRecorder()
        val source = AudioRecordStreamingSource(FallbackPcmRecorderFactory { recorder })
        source.startCapture {}
        assertFailsWith<IllegalStateException> { source.startCapture {} }
        source.release()
        assertTrue(recorder.closed.get(), "the refused start released the mic it had opened")
    }

    @Test
    fun `no source at all is a microphone failure, not a crash on a null`() {
        val source = AudioRecordStreamingSource(FallbackPcmRecorderFactory { null })
        val failure = assertFailsWith<IllegalStateException> { source.startCapture {} }
        assertEquals("microphone unavailable", failure.message)
        // Releasing something that never started is a no-op.
        source.release()
    }

    @Test
    fun `release is idempotent and closes the session exactly once`() {
        val recorder = ScriptedRecorder()
        val source = AudioRecordStreamingSource(FallbackPcmRecorderFactory { recorder })
        source.startCapture {}
        waitUntil("capture produced a chunk") { recorder.reads.get() > 0 }
        source.release()
        source.release()
        assertEquals(1, recorder.releases.get())
        assertEquals(1, recorder.stops.get())
    }

    @Test
    fun `stop then release from racing threads never closes the session twice`() {
        val recorder = ScriptedRecorder()
        val source = AudioRecordStreamingSource(FallbackPcmRecorderFactory { recorder })
        source.startCapture {}
        waitUntil("capture produced a chunk") { recorder.reads.get() > 0 }

        val startGate = CountDownLatch(1)
        val threads = (1..8).map { index ->
            Thread {
                startGate.await()
                if (index % 2 == 0) source.stopCapture() else source.release()
            }.apply { start() }
        }
        startGate.countDown()
        threads.forEach { it.join(5_000) }
        source.release()

        assertEquals(1, recorder.releases.get(), "the native session is released once")
        assertTrue(recorder.releases.get() <= 1)
    }

    @Test
    fun `a read failure ends the take without leaving the reader spinning`() {
        val recorder = ScriptedRecorder().apply { failAfter = 3 }
        val source = AudioRecordStreamingSource(FallbackPcmRecorderFactory { recorder })
        val chunks = AtomicInteger()
        source.startCapture { chunks.incrementAndGet() }
        waitUntil("the reader stopped at the failing read") { recorder.reads.get() > 3 }
        source.stopCapture()
        assertTrue(chunks.get() in 1..3, "chunks=${chunks.get()}")
        source.release()
    }

    private fun waitUntil(what: String, timeoutMs: Long = 2_000, condition: () -> Boolean) {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            if (condition()) return
            Thread.sleep(5)
        }
        fail("timed out waiting until $what")
    }
}
