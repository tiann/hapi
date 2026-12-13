package app.hapi.protocol.chat

import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

/** Parsed `AGENT_NOTIFY_SUMMARY {...}` trailing status summary (web `NotifySummary`). */
data class NotifySummary(
    val version: Int? = null,
    val agent: String? = null,
    val project: String? = null,
    val status: String? = null,
    val action: String? = null,
    val summary: String? = null,
)

data class NotifySummaryDisplay(
    val visibleText: String,
    val summary: NotifySummary,
)

data class NotifySummaryProse(
    val visibleText: String,
    val summary: NotifySummary?,
)

/**
 * Port of `shared/src/messages.ts` `splitNotifySummary` / `stripNotifySummaryFooter` /
 * `extractNotifySummary`: strips machine-readable `AGENT_NOTIFY_SUMMARY {...}` footers
 * (including truncated or malformed standalone final-line near misses) from display/copy
 * prose while preserving quoted examples and mid-body mentions.
 */
object NotifySummaryParser {
    private const val PREFIX = "AGENT_NOTIFY_SUMMARY"

    // A null object represents a strippable near miss, not a parsed summary.
    private data class Footer(val start: Int, val obj: JsonObject?)

    /** Strip the display footer once, and expose its metadata only when requested and valid. */
    fun displayProse(text: String, includeSummary: Boolean): NotifySummaryProse {
        val footer = findFooter(text, stripNearMisses = true) ?: return NotifySummaryProse(text, null)
        return NotifySummaryProse(
            visibleText = visibleTextBefore(text, footer.start),
            summary = if (includeSummary) footer.obj?.toSummary() else null,
        )
    }

    fun extractNotifySummary(text: String?): NotifySummary? {
        if (text == null) return null
        return findFooter(text, stripNearMisses = false)?.obj?.toSummary()
    }

    fun splitNotifySummary(text: String?): NotifySummaryDisplay? {
        if (text == null) return null
        val footer = findFooter(text, stripNearMisses = false) ?: return null
        val summary = footer.obj?.toSummary() ?: return null
        return NotifySummaryDisplay(visibleTextBefore(text, footer.start), summary)
    }

    fun stripNotifySummaryFooter(text: String): String {
        val footer = findFooter(text, stripNearMisses = true) ?: return text
        return visibleTextBefore(text, footer.start)
    }

    private fun findFooter(text: String, stripNearMisses: Boolean): Footer? {
        // Trim the trailing whitespace by index, then locate the last nonblank LF-delimited line.
        val lineEnd = trimEndIndex(text, text.length)
        if (lineEnd < PREFIX.length) return null
        val lineStart = text.lastIndexOf('\n', lineEnd - 1) + 1
        if (lineEnd - lineStart < PREFIX.length) return null
        val firstMarker = text.indexOf(PREFIX, lineStart)
        if (firstMarker < 0) return null

        val contentStart = skipWhitespace(text, lineStart, firstMarker)
        var start = firstMarker
        while (start >= 0) {
            // Standalone (possibly indented) and glued markers qualify; prose separated by
            // whitespace does not. Try candidates in source order, including after a bad JSON suffix.
            if (start == contentStart || !text[start - 1].isWhitespace()) {
                val jsonStart = skipWhitespace(text, start + PREFIX.length, lineEnd)
                if (jsonStart < lineEnd && text[jsonStart] == '{' && text[lineEnd - 1] == '}') {
                    val obj = runCatching {
                        HapiJson.parseToJsonElement(text.substring(jsonStart, lineEnd)) as? JsonObject
                    }.getOrNull()
                    if (obj != null) return Footer(start, obj)
                }
            }
            start = text.indexOf(PREFIX, start + PREFIX.length)
        }

        // Only a marker that owns its line can be a strippable near miss. A later
        // valid marker has precedence over it, so classify it only after the strict scan.
        if (!stripNearMisses || firstMarker != contentStart) return null
        val payloadStart = skipWhitespace(text, firstMarker + PREFIX.length, lineEnd)
        if (payloadStart == lineEnd) return null
        if (text[payloadStart] == '{') {
            val objectEnd = jsonObjectEnd(text, payloadStart, lineEnd)
            // lineEnd is already trimmed, so anything between these offsets is trailing content.
            if (objectEnd >= 0 && objectEnd < lineEnd) return null
        }
        return Footer(firstMarker, null)
    }

    private fun skipWhitespace(text: String, start: Int, end: Int): Int {
        var index = start
        while (index < end && text[index].isWhitespace()) index++
        return index
    }

    private fun trimEndIndex(text: String, end: Int): Int {
        var index = end
        while (index > 0 && text[index - 1].isWhitespace()) index--
        return index
    }

    private fun visibleTextBefore(text: String, start: Int): String = text.substring(0, trimEndIndex(text, start))

    private fun JsonObject.toSummary(): NotifySummary {
        fun str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val version = (this["version"] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
        return NotifySummary(
            version = version,
            agent = str("agent"),
            project = str("project"),
            status = str("status"),
            action = str("action"),
            summary = str("summary"),
        )
    }

    private fun jsonObjectEnd(text: String, start: Int, end: Int): Int {
        var depth = 0
        var inString = false
        var escaped = false
        for (i in start until end) {
            val c = text[i]
            if (inString) {
                if (escaped) escaped = false
                else if (c == '\\') escaped = true
                else if (c == '"') inString = false
                continue
            }
            when (c) {
                '"' -> inString = true
                '{' -> depth++
                '}' -> {
                    depth--
                    if (depth == 0) return i + 1
                }
            }
        }
        return -1
    }
}
