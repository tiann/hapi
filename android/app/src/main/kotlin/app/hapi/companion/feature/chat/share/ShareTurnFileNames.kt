package app.hapi.companion.feature.chat.share

import java.text.Normalizer
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

/**
 * Export file naming for shared turns: `HAPI-<sanitized title>-<local
 * timestamp>.png`. Title sanitizing keeps the name a single safe path
 * segment on any platform.
 */
object ShareTurnFileNames {

    /** Characters no filename component may carry. */
    private val ILLEGAL_CHARACTERS = setOf('<', '>', ':', '"', '/', '\\', '|', '?', '*')

    /** Longest title allowed in a file name, counted in code points. */
    private const val MAX_TITLE_CODE_POINTS = 80

    /**
     * Longest title allowed in a file name, counted in UTF-8 bytes. Eighty
     * CJK code points are 240 bytes; with the prefix, stamp and extension
     * that passes the usual 255-byte limit of a file name and the PNG write
     * fails. This cap keeps the whole name under 210 bytes.
     */
    private const val MAX_TITLE_UTF8_BYTES = 180

    private val WHITESPACE = Regex("\\s+")
    private val DASH_RUN = Regex("-{2,}")
    private val EDGE_TRIM = Regex("^[ .-]+|[ .-]+$")

    private val STAMP_FORMAT = DateTimeFormatter.ofPattern("yyyyMMddHHmmss", Locale.US)

    /** Fallback segment when the title carries no usable characters. */
    const val FALLBACK_TITLE = "Shared turn"

    /**
     * Reduce a session title to a file-name-safe segment: compatibility
     * normalization, control-character removal, illegal-character
     * replacement, whitespace collapsing (runs become one space, kept in
     * the name like the reference), dash collapsing, edge trimming, a
     * fallback for empty results, and a length cap in code points and in
     * UTF-8 bytes (never splitting a code point) with a final edge trim.
     */
    fun sanitizeTitle(title: String): String {
        val normalized = Normalizer.normalize(title, Normalizer.Form.NFKC)
        val cleaned = buildString(normalized.length) {
            for (character in normalized) {
                val code = character.code
                when {
                    code < 32 || code == 127 -> Unit
                    character in ILLEGAL_CHARACTERS -> append('-')
                    else -> append(character)
                }
            }
        }
        val dashed = DASH_RUN.replace(WHITESPACE.replace(cleaned, " "), "-")
        val trimmed = EDGE_TRIM.replace(dashed, "")
        val usable = trimmed.ifEmpty { FALLBACK_TITLE }
        val byCodePoints = usable.takeCodePointsWhile(MAX_TITLE_CODE_POINTS) { 1 }
        val byBytes = byCodePoints.takeCodePointsWhile(MAX_TITLE_UTF8_BYTES, ::utf8Width)
        return EDGE_TRIM.replace(byBytes, "")
    }

    /** The leading code points of [this] whose running [cost] stays within [limit]. */
    private fun String.takeCodePointsWhile(limit: Int, cost: (codePoint: Int) -> Int): String {
        val builder = StringBuilder()
        var used = 0
        var index = 0
        while (index < length) {
            val codePoint = codePointAt(index)
            val next = used + cost(codePoint)
            if (next > limit) break
            builder.appendCodePoint(codePoint)
            used = next
            index += Character.charCount(codePoint)
        }
        return builder.toString()
    }

    /** Width of one code point in UTF-8. */
    private fun utf8Width(codePoint: Int): Int = when {
        codePoint < 0x80 -> 1
        codePoint < 0x800 -> 2
        codePoint < 0x10000 -> 3
        else -> 4
    }

    /**
     * Full export name with a local-time `yyyyMMddHHmmss` stamp, e.g.
     * `HAPI-Release Notes-20260802103045.png`.
     */
    fun shareImageFileName(
        title: String,
        timestampMs: Long,
        zone: ZoneId = ZoneId.systemDefault(),
    ): String {
        val stamp = STAMP_FORMAT.withZone(zone).format(Instant.ofEpochMilli(timestampMs))
        return "HAPI-${sanitizeTitle(title)}-$stamp.png"
    }
}
