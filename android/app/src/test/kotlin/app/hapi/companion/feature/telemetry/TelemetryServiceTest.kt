@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.telemetry

import app.hapi.data.telemetry.TelemetryOutboxStore
import app.hapi.data.telemetry.TelemetryUplink
import app.hapi.protocol.wire.TelemetryBatchWire
import app.hapi.protocol.wire.TelemetryDeviceWire
import app.hapi.protocol.wire.TelemetryIngestResponseWire
import app.hapi.protocol.wire.TelemetryLevel
import java.io.File
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class TelemetryServiceTest {

    private class RecordingUplink : TelemetryUplink {
        val posts = mutableListOf<TelemetryBatchWire>()
        var result: TelemetryUplink.Result = TelemetryUplink.Result.Accepted(
            TelemetryIngestResponseWire(accepted = 1)
        )

        override suspend fun post(batch: TelemetryBatchWire): TelemetryUplink.Result {
            posts += batch
            return result
        }
    }

    private fun TestScope.buildService(
        uplink: TelemetryUplink,
        level: MutableStateFlow<TelemetryLevel> = MutableStateFlow(TelemetryLevel.OFF),
        outboxFile: File = File(tempDir(), "outbox.json"),
        foreground: MutableStateFlow<Boolean> = MutableStateFlow(true),
        nowMs: () -> Long = { 0L },
    ): TelemetryService = TelemetryService(
        scope = backgroundScope,
        uplink = uplink,
        outbox = TelemetryOutboxStore(outboxFile, ioDispatcher = Dispatchers.Unconfined),
        device = TelemetryDeviceWire(id = "device-1", kind = "berry", origin = "direct"),
        appVersion = "test",
        level = level,
        foreground = foreground,
        now = nowMs,
    ).also { runCurrent() }

    private fun tempDir(): File = Files.createTempDirectory("telemetry-test").toFile()

    private val data = buildJsonObject {
        put("openedAt", 0L)
        put("entry", "list-click")
    }

    @Test
    fun `capture is a no-op while the negotiated level is off`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.OFF)
        val service = buildService(uplink, level)

        service.capture("session_open", data, sessionId = "s1")
        advanceUntilIdle()

        assertEquals(0, service.snapshot().queued)
        assertTrue(uplink.posts.isEmpty())
    }

    @Test
    fun `capture enqueues at the negotiated level and unknown kinds are dropped`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val service = buildService(uplink, level)

        service.capture("session_open", data, sessionId = "s1")
        service.capture("not_a_kind", data)
        service.capture("web_vital", data) // minLevel 2 > 1

        assertEquals(1, service.snapshot().queued)
    }

    @Test
    fun `threshold flush delivers a batch and clears the queue`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val service = buildService(uplink, level)

        repeat(32) { service.capture("session_open", data, sessionId = "s$it") }
        runCurrent()
        advanceUntilIdle()

        assertEquals(1, uplink.posts.size)
        val batch = uplink.posts.single()
        assertEquals(32, batch.events.size)
        assertEquals("berry", batch.device.kind)
        assertEquals("ux", batch.events.first().domain)
        assertEquals(0, service.snapshot().queued)
    }

    @Test
    fun `retryable failure parks the queue in the outbox and retries with backoff`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val outboxFile = File(tempDir(), "parked.json")
        val service = buildService(uplink, level, outboxFile = outboxFile)

        uplink.result = TelemetryUplink.Result.Retryable(null, "offline")
        repeat(32) { service.capture("session_open", data, sessionId = "s$it") }
        runCurrent()
        advanceUntilIdle()

        // First attempt failed; the queue parked on disk.
        assertEquals(1, uplink.posts.size)
        assertEquals(0, service.snapshot().queued)
        assertEquals(32, TelemetryOutboxStore(outboxFile, ioDispatcher = Dispatchers.Unconfined).read().size)

        // The backoff retry (virtual time: 1s, 2s, …) drains once the hub answers.
        uplink.result = TelemetryUplink.Result.Accepted(TelemetryIngestResponseWire(accepted = 32))
        advanceTimeBy(10_000)
        advanceUntilIdle()

        assertEquals(2, uplink.posts.size)
        assertTrue(TelemetryOutboxStore(outboxFile, ioDispatcher = Dispatchers.Unconfined).read().isEmpty())
    }

    @Test
    fun `gone endpoint stops collection until the level re-arms`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val service = buildService(uplink, level)

        uplink.result = TelemetryUplink.Result.Gone(404)
        repeat(32) { service.capture("session_open", data, sessionId = "s$it") }
        runCurrent()
        advanceUntilIdle()

        assertTrue(service.snapshot().endpointGone)
        assertEquals(1, uplink.posts.size)

        // Captures are no-ops while Gone.
        service.capture("session_open", data)
        assertEquals(0, service.snapshot().queued)

        // A level change re-arms the endpoint.
        level.value = TelemetryLevel.DETAILED
        uplink.result = TelemetryUplink.Result.Accepted(TelemetryIngestResponseWire())
        runCurrent()
        advanceUntilIdle()
        assertTrue(!service.snapshot().endpointGone)
    }

    @Test
    fun `rejected batch is dropped and never resent`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val outboxFile = File(tempDir(), "rejected.json")
        val service = buildService(uplink, level, outboxFile = outboxFile)

        uplink.result = TelemetryUplink.Result.Rejected(400)
        repeat(32) { service.capture("session_open", data, sessionId = "s$it") }
        runCurrent()
        advanceUntilIdle()

        assertEquals(1, uplink.posts.size)
        assertEquals(0, service.snapshot().queued)
        assertTrue(TelemetryOutboxStore(outboxFile, ioDispatcher = Dispatchers.Unconfined).read().isEmpty())
    }

    @Test
    fun `background parks the queue after one best-effort flush`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val outboxFile = File(tempDir(), "background.json")
        val foreground = MutableStateFlow(true)
        val service = buildService(uplink, level, outboxFile = outboxFile, foreground = foreground)

        uplink.result = TelemetryUplink.Result.Retryable(null, "offline")
        service.capture("session_open", data, sessionId = "s1")
        foreground.value = false
        runCurrent()
        advanceUntilIdle()

        // The capture stayed under the threshold; background flushed it once
        // (failed), then parked it in the outbox.
        assertEquals(1, uplink.posts.size)
        assertEquals(1, TelemetryOutboxStore(outboxFile, ioDispatcher = Dispatchers.Unconfined).read().size)
    }

    @Test
    fun `oversize events are refused before queueing`() = runTest {
        val uplink = RecordingUplink()
        val level = MutableStateFlow(TelemetryLevel.METADATA)
        val service = buildService(uplink, level)

        val big = buildJsonObject {
            put("blob", "x".repeat(TelemetryContractForTest.EVENT_TOTAL_BYTES_CEILING + 1000))
        }
        service.capture("session_open", big)

        assertEquals(0, service.snapshot().queued)
    }
}

/** Local alias so the test reads like the contract it asserts. */
private object TelemetryContractForTest {
    const val EVENT_TOTAL_BYTES_CEILING = app.hapi.protocol.wire.TelemetryContract.EVENT_TOTAL_BYTES_CEILING
}
