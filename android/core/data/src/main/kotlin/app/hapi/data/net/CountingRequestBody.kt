package app.hapi.data.net

import okhttp3.MediaType
import okhttp3.RequestBody
import okio.Buffer
import okio.BufferedSink
import okio.ForwardingSink
import okio.buffer

/**
 * OkHttp [RequestBody] wrapper that reports bytes written to the transport
 * sink in real time. Used by attachment uploads so slow mobile uplinks show
 * live percentage / byte progress.
 */
class CountingRequestBody(
    private val delegate: RequestBody,
    private val onProgress: (bytesWritten: Long, contentLength: Long) -> Unit,
) : RequestBody() {

    override fun contentType(): MediaType? = delegate.contentType()

    override fun contentLength(): Long = delegate.contentLength()

    override fun isOneShot(): Boolean = delegate.isOneShot()

    override fun isDuplex(): Boolean = delegate.isDuplex()

    override fun writeTo(sink: BufferedSink) {
        val total = contentLength()
        var uploaded = 0L
        var lastPercent = -1
        onProgress(0L, total)
        val countingSink = object : ForwardingSink(sink) {
            override fun write(source: Buffer, byteCount: Long) {
                super.write(source, byteCount)
                uploaded += byteCount
                if (total > 0L) {
                    val clamped = uploaded.coerceAtMost(total)
                    val percent = ((clamped * 100L) / total).toInt().coerceIn(0, 100)
                    if (percent != lastPercent || clamped >= total) {
                        lastPercent = percent
                        onProgress(clamped, total)
                    }
                } else {
                    onProgress(uploaded, total)
                }
            }
        }
        val buffered = countingSink.buffer()
        delegate.writeTo(buffered)
        buffered.flush()
    }
}
