package app.hapi.data.net

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import okio.Buffer

class CountingRequestBodyTest {

    @Test
    fun `reports monotonic byte and percent progress while writing exact payload`() {
        val payload = ByteArray(64 * 1024) { index -> (index % 251).toByte() }
        val delegate = payload.toRequestBody("application/json; charset=utf-8".toMediaType())
        val progressEvents = mutableListOf<Pair<Long, Long>>()
        val counting = CountingRequestBody(delegate) { written, total ->
            progressEvents += written to total
        }

        assertEquals(payload.size.toLong(), counting.contentLength())
        assertEquals(delegate.contentType(), counting.contentType())

        val sink = Buffer()
        counting.writeTo(sink)

        assertTrue(payload.contentEquals(sink.readByteArray()))
        assertTrue(progressEvents.size >= 2, "expected start + completion progress events")
        assertEquals(0L to payload.size.toLong(), progressEvents.first())
        assertEquals(payload.size.toLong() to payload.size.toLong(), progressEvents.last())
        // Progress must be monotonically non-decreasing.
        progressEvents.zipWithNext().forEach { (prev, next) ->
            assertTrue(next.first >= prev.first, "written bytes must not decrease: $prev -> $next")
            assertEquals(payload.size.toLong(), next.second)
        }
    }

    @Test
    fun `forwards isOneShot and isDuplex from delegate`() {
        val oneShotDelegate = object : okhttp3.RequestBody() {
            override fun contentType() = "application/octet-stream".toMediaType()
            override fun isOneShot() = true
            override fun isDuplex() = true
            override fun writeTo(sink: okio.BufferedSink) = Unit
        }
        val counting = CountingRequestBody(oneShotDelegate) { _, _ -> }
        assertTrue(counting.isOneShot())
        assertTrue(counting.isDuplex())
    }
}
