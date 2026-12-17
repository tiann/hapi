package app.hapi.protocol.chat

import app.hapi.protocol.wire.SESSION_EXPORT_MOBILE_MAX_BYTES
import app.hapi.protocol.wire.SessionExport
import java.io.BufferedWriter
import java.io.OutputStream
import java.io.OutputStreamWriter
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.json.JsonElement

/**
 * Port of `web/src/lib/sessionExport/download.ts` — the format enum, filename
 * builder, artifact assembly (fetch → bytes → size guard) and the size
 * formatter shared with the dialog UI. Everything here is pure and
 * JVM-testable; the web's Blob download is replaced by Android's
 * SAF save / share outlets at the app layer.
 */

/** `SessionExportFormat` — JSON (lossless) or Markdown (readable). */
enum class SessionExportFormat(
    /** `hapi.sessionExportFormat` persistence value. */
    val storageValue: String,
    val extension: String,
    /** Intent/SAF mime (no `;charset` suffix — Android parses these itself). */
    val mimeType: String,
) {
    JSON("json", "json", "application/json"),
    MARKDOWN("markdown", "md", "text/markdown");

    companion object {
        /** `readSessionExportFormat`: only "markdown" selects Markdown; anything else → JSON. */
        fun fromStorageValue(value: String?): SessionExportFormat =
            if (value == MARKDOWN.storageValue) MARKDOWN else JSON
    }
}

/** `getSessionTitle` (download.ts variant): name ?? summary ?? path tail ?? id[:8]. */
private fun filenameTitle(export: SessionExport): String {
    val metadata = export.session.metadata
    return metadata?.name
        ?: metadata?.summary?.text
        ?: metadata?.path?.split('/')?.filter { it.isNotEmpty() }?.lastOrNull()
        ?: export.session.id.take(8)
}

private val SLUG_INVALID_RUN = Regex("[^a-z0-9一-鿿]+")
private val SLUG_EDGE_DASHES = Regex("^-+|-+$")

/** `slugify`: lowercase, keep [a-z0-9] + CJK, runs of anything else → '-', trim edges. */
internal fun slugifySessionExportTitle(value: String): String {
    val slug = value.trim().lowercase()
        .replace(SLUG_INVALID_RUN, "-")
        .replace(SLUG_EDGE_DASHES, "")
    return slug.ifEmpty { "session" }
}

/**
 * JS `Date` validity bound: epoch-ms magnitudes beyond ±8_640_000_000_000_000
 * are `NaN` in JS (`Invalid Date`), and the web formatters fall back to
 * `String(value)` / the current date.
 */
internal const val MAX_JS_EPOCH_MS: Long = 8_640_000_000_000_000L

private val ISO_MILLIS_UTC: DateTimeFormatter =
    DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

private val ISO_DATE_UTC: DateTimeFormatter =
    DateTimeFormatter.ofPattern("uuuu-MM-dd").withZone(ZoneOffset.UTC)

/** `formatTimestamp` (markdown.ts): `Date#toISOString()` — UTC, 3-digit millis. */
internal fun formatExportTimestamp(value: Long): String =
    if (kotlin.math.abs(value) > MAX_JS_EPOCH_MS) value.toString()
    else ISO_MILLIS_UTC.format(Instant.ofEpochMilli(value))

/** `formatDate` (download.ts): UTC `YYYY-MM-DD`; invalid dates fall back to today. */
internal fun formatExportDate(value: Long): String =
    if (kotlin.math.abs(value) > MAX_JS_EPOCH_MS) ISO_DATE_UTC.format(Instant.now())
    else ISO_DATE_UTC.format(Instant.ofEpochMilli(value))

/** `buildSessionExportFilename`: `{slug≤80}-{id[:8]}-{YYYY-MM-DD}.{json|md}`. */
fun buildSessionExportFilename(export: SessionExport, format: SessionExportFormat): String {
    val slug = slugifySessionExportTitle(filenameTitle(export)).take(80)
    val shortId = export.session.id.take(8)
    return "$slug-$shortId-${formatExportDate(export.exportedAt)}.${format.extension}"
}

/** A built export ready for the save/share outlet. */
data class SessionExportArtifact(
    val filename: String,
    val format: SessionExportFormat,
    val text: String,
    val messageCount: Int,
    /** UTF-8 size of [text] (the web twin's `blob.size`). */
    val byteCount: Long,
)

/** `downloadSessionExport`'s non-fetch half: build + size-guard. */
sealed class SessionExportArtifactResult {
    data class Ready(val artifact: SessionExportArtifact) : SessionExportArtifactResult()
    data class TooLarge(val count: Int, val estimatedBytes: Long, val maxBytes: Long) : SessionExportArtifactResult()
}

/** Metadata of an export artifact streamed directly into storage. */
data class SessionExportStagedInfo(
    val filename: String,
    val format: SessionExportFormat,
    val messageCount: Int,
    /** Exact UTF-8 size written (the web twin's `blob.size`). */
    val byteCount: Long,
)

/** Outcome of [writeSessionExportArtifact]. */
sealed class SessionExportWriteResult {
    data class Written(val info: SessionExportStagedInfo) : SessionExportWriteResult()
    data class TooLarge(val count: Int, val estimatedBytes: Long, val maxBytes: Long) : SessionExportWriteResult()
}

/**
 * Counts UTF-8 bytes streamed to [delegate], forwarding bytes only while the
 * running total stays within [maxBytes]. Once exceeded, disk/sink writes stop
 * immediately while counting continues without extra heap allocation so the
 * caller receives the honest total size and can discard the partial file.
 */
private class CappedCountingOutputStream(
    private val delegate: OutputStream,
    private val maxBytes: Long,
) : OutputStream() {
    var byteCount: Long = 0L
        private set
    var exceeded: Boolean = false
        private set

    override fun write(b: Int) {
        byteCount += 1
        if (!exceeded) {
            if (byteCount <= maxBytes) {
                delegate.write(b)
            } else {
                exceeded = true
            }
        }
    }

    override fun write(b: ByteArray, off: Int, len: Int) {
        if (len <= 0) return
        byteCount += len
        if (!exceeded) {
            if (byteCount <= maxBytes) {
                delegate.write(b, off, len)
            } else {
                exceeded = true
            }
        }
    }

    override fun flush() {
        if (!exceeded) delegate.flush()
    }
}

/**
 * Computes the UTF-8 byte length of [text] in a single zero-allocation pass,
 * avoiding a full `text.toByteArray(Charsets.UTF_8)` copy just to check size.
 */
internal fun utf8ByteLength(text: CharSequence): Long {
    var bytes = 0L
    var index = 0
    val len = text.length
    while (index < len) {
        val ch = text[index]
        when {
            ch.code <= 0x7F -> bytes += 1
            ch.code <= 0x7FF -> bytes += 2
            ch.isHighSurrogate() && index + 1 < len && text[index + 1].isLowSurrogate() -> {
                bytes += 4
                index++
            }
            // BMP code point (or unpaired surrogate replaced with U+FFFD in UTF-8).
            else -> bytes += 3
        }
        index++
    }
    return bytes
}

/**
 * Streams serialized UTF-8 JSON (pretty-printed from [raw], byte-parity with
 * `JSON.stringify(payload, null, 2) + "\n"`, with unpaired surrogates escaped
 * as `\udXXX`) or Markdown directly into [output] via a [BufferedWriter] /
 * [OutputStreamWriter] — avoiding redundant full-payload [String] and
 * [ByteArray] copies in heap. Enforces [maxBytes] (default
 * [SESSION_EXPORT_MOBILE_MAX_BYTES]); callers should discard the target file
 * when [SessionExportWriteResult.TooLarge] is returned.
 */
fun writeSessionExportArtifact(
    export: SessionExport,
    raw: JsonElement,
    format: SessionExportFormat,
    output: OutputStream,
    maxBytes: Long = SESSION_EXPORT_MOBILE_MAX_BYTES,
): SessionExportWriteResult {
    val counting = CappedCountingOutputStream(output, maxBytes)
    val writer = BufferedWriter(OutputStreamWriter(counting, Charsets.UTF_8), 8 * 1024)
    when (format) {
        SessionExportFormat.JSON -> {
            writeSafeStringify(writer, raw)
            writer.append('\n')
        }
        SessionExportFormat.MARKDOWN -> writeSessionMarkdown(export, writer)
    }
    writer.flush()
    if (counting.exceeded) {
        return SessionExportWriteResult.TooLarge(
            count = export.messages.size,
            estimatedBytes = counting.byteCount,
            maxBytes = maxBytes,
        )
    }
    return SessionExportWriteResult.Written(
        SessionExportStagedInfo(
            filename = buildSessionExportFilename(export, format),
            format = format,
            messageCount = export.messages.size,
            byteCount = counting.byteCount,
        ),
    )
}

/**
 * Renders the fetched payload into outlet text (pretty JSON from the raw
 * element — byte-parity with `JSON.stringify(payload, null, 2)` — or the
 * Markdown serializer) and enforces the client-side byte cap without
 * allocating a redundant UTF-8 [ByteArray] to measure [byteCount].
 *
 * Production outlets should prefer [writeSessionExportArtifact] to stream
 * straight to a staged cache file without holding the full serialized text in
 * heap.
 */
fun buildSessionExportArtifact(
    export: SessionExport,
    raw: JsonElement,
    format: SessionExportFormat,
    maxBytes: Long = SESSION_EXPORT_MOBILE_MAX_BYTES,
): SessionExportArtifactResult {
    val text = buildString {
        when (format) {
            SessionExportFormat.JSON -> {
                writeSafeStringify(this, raw)
                append('\n')
            }
            SessionExportFormat.MARKDOWN -> writeSessionMarkdown(export, this)
        }
    }
    val byteCount = utf8ByteLength(text)
    if (byteCount > maxBytes) {
        return SessionExportArtifactResult.TooLarge(
            count = export.messages.size,
            estimatedBytes = byteCount,
            maxBytes = maxBytes,
        )
    }
    return SessionExportArtifactResult.Ready(
        SessionExportArtifact(
            filename = buildSessionExportFilename(export, format),
            format = format,
            text = text,
            messageCount = export.messages.size,
            byteCount = byteCount,
        ),
    )
}

/** `formatExportSize` (SessionExportDialog.tsx): B / KiB / MiB / GiB, 0 or 1 fraction digit. */
fun formatExportSize(bytes: Long): String {
    val units = arrayOf("B", "KiB", "MiB", "GiB")
    var value = bytes.toDouble()
    var unitIndex = 0
    while (value >= 1024 && unitIndex < units.size - 1) {
        value /= 1024
        unitIndex += 1
    }
    val text = String.format(Locale.US, if (unitIndex == 0) "%.0f" else "%.1f", value)
    return "$text ${units[unitIndex]}"
}
