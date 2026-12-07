package app.hapi.protocol.chat

import app.hapi.protocol.wire.stringOrNull
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * JavaScript-semantics helpers for the chat pipeline port.
 *
 * The reference implementation (`web/src/chat/`) manipulates `unknown` wire
 * values with JS semantics. This file pins the exact conventions used by the
 * Kotlin transliteration:
 *
 * - TS `undefined` (absent key) maps to Kotlin `null`.
 * - TS `null` (explicit JSON null) maps to [JsonNull].
 * - TS `a ?? b` on wire values must treat BOTH as missing — use [orNull]
 *   before Kotlin's `?:`.
 * - TS truthiness (`if (value)`) is [jsTruthy]/[isNullOrEmpty] depending on
 *   the static type at the call site.
 */

/** Collapse JSON `null` into Kotlin `null` so `?:` mirrors TS `??`. */
internal fun JsonElement?.orNull(): JsonElement? = if (this == null || this is JsonNull) null else this

/** `shared/src/utils.ts` `isObject` (arrays never carry the string keys probed after it). */
internal fun asObject(value: JsonElement?): JsonObject? = value as? JsonObject

/** `shared/src/utils.ts` `asString` — JSON string or null (numbers are not strings). */
internal fun asString(value: JsonElement?): String? = value.stringOrNull

/** `shared/src/utils.ts` `asNumber` — finite JSON number or null (strings are not numbers). */
internal fun asNumber(value: JsonElement?): Double? {
    val primitive = value as? JsonPrimitive ?: return null
    if (primitive.isString || primitive is JsonNull) return null
    val parsed = primitive.content.toDoubleOrNull() ?: return null
    return if (parsed.isFinite()) parsed else null
}

/** JS `Boolean(value)` over a wire value. */
internal fun jsTruthy(value: JsonElement?): Boolean {
    if (value == null || value is JsonNull) return false
    if (value is JsonObject || value is JsonArray) return true
    val primitive = value as? JsonPrimitive ?: return false
    if (primitive.isString) return primitive.content.isNotEmpty()
    return when (primitive.content) {
        "true" -> true
        "false" -> false
        else -> primitive.content.toDoubleOrNull()?.let { it != 0.0 && !it.isNaN() } ?: true
    }
}

/**
 * `shared/src/utils.ts` `safeStringify`: strings pass through; everything else
 * is `JSON.stringify(value, null, 2)`. Hand-rolled to reproduce
 * `JSON.stringify` output byte-for-byte (2-space indent, `": "` after keys,
 * insertion-order keys, JS string escaping, JS number formatting).
 */
internal fun safeStringify(value: JsonElement?): String {
    if (value == null) return "undefined" // TS String(undefined); unreachable from wire JSON.
    if (value is JsonPrimitive && value.isString) return value.content
    return buildString { writeSafeStringify(this, value) }
}

/**
 * Streaming variant of [safeStringify]: writes directly into [out] (e.g. a
 * [java.io.BufferedWriter] over a staging file) without materializing the full
 * serialized payload as an intermediate [String] in heap.
 */
internal fun writeSafeStringify(out: Appendable, value: JsonElement?) {
    if (value == null) {
        out.append("undefined")
        return
    }
    if (value is JsonPrimitive && value.isString) {
        out.append(value.content)
        return
    }
    jsStringifyInto(out, value, indent = 2, depth = 0)
}

private fun appendSpaces(out: Appendable, count: Int) {
    repeat(count) { out.append(' ') }
}

private const val HEX_DIGITS = "0123456789abcdef"

private fun appendUnicodeEscape(out: Appendable, ch: Char) {
    val code = ch.code
    out.append("\\u")
    out.append(HEX_DIGITS[(code ushr 12) and 0xf])
    out.append(HEX_DIGITS[(code ushr 8) and 0xf])
    out.append(HEX_DIGITS[(code ushr 4) and 0xf])
    out.append(HEX_DIGITS[code and 0xf])
}

private fun jsStringifyInto(out: Appendable, value: JsonElement, indent: Int, depth: Int) {
    when (value) {
        is JsonNull -> out.append("null")
        is JsonPrimitive -> {
            if (value.isString) {
                appendJsQuoted(out, value.content)
            } else {
                // Fixture inputs are JS-canonical already; normalize the lexeme
                // through the JS number formatter for exactness.
                val number = value.content.toDoubleOrNull()
                out.append(if (number != null) formatJsNumber(number) else value.content)
            }
        }
        is JsonArray -> {
            if (value.isEmpty()) {
                out.append("[]")
                return
            }
            out.append('[')
            val childIndent = indent * (depth + 1)
            val closeIndent = indent * depth
            value.forEachIndexed { index, item ->
                if (index > 0) out.append(',')
                out.append('\n')
                appendSpaces(out, childIndent)
                jsStringifyInto(out, item, indent, depth + 1)
            }
            out.append('\n')
            appendSpaces(out, closeIndent)
            out.append(']')
        }
        is JsonObject -> {
            if (value.isEmpty()) {
                out.append("{}")
                return
            }
            out.append('{')
            val childIndent = indent * (depth + 1)
            val closeIndent = indent * depth
            var first = true
            for ((key, item) in value) {
                if (!first) out.append(',')
                first = false
                out.append('\n')
                appendSpaces(out, childIndent)
                appendJsQuoted(out, key)
                out.append(": ")
                jsStringifyInto(out, item, indent, depth + 1)
            }
            out.append('\n')
            appendSpaces(out, closeIndent)
            out.append('}')
        }
    }
}

/**
 * JSON.stringify string escaping: `"`, `\`, control chars; everything else
 * verbatim. Unpaired surrogates are the one exception JSON.stringify makes:
 * it emits them as lowercase `\udXXX` escapes, so a code unit that UTF-8
 * could not carry (it would turn into `?` or U+FFFD on the way to bytes)
 * survives the round trip. Valid pairs stay verbatim.
 */
internal fun appendJsQuoted(out: Appendable, text: String) {
    out.append('"')
    var index = 0
    while (index < text.length) {
        val ch = text[index]
        when {
            ch == '"' -> out.append("\\\"")
            ch == '\\' -> out.append("\\\\")
            ch == '\b' -> out.append("\\b")
            ch == '\u000C' -> out.append("\\f")
            ch == '\n' -> out.append("\\n")
            ch == '\r' -> out.append("\\r")
            ch == '\t' -> out.append("\\t")
            ch < ' ' -> appendUnicodeEscape(out, ch)
            ch.isHighSurrogate() && index + 1 < text.length && text[index + 1].isLowSurrogate() -> {
                out.append(ch).append(text[index + 1])
                index++
            }
            ch.isSurrogate() -> appendUnicodeEscape(out, ch)
            else -> out.append(ch)
        }
        index++
    }
    out.append('"')
}

private const val MAX_SAFE_INTEGER_DOUBLE = 9.007199254740991E15

/**
 * ECMAScript Number-to-string for the values that occur in this protocol:
 * integral doubles print without a fraction (`1`, not `1.0`), everything else
 * uses the shortest round-trip form Kotlin produces (matches JS for the
 * decimal fractions in play, e.g. `0.9`).
 */
internal fun formatJsNumber(value: Double): String {
    if (value == 0.0) return "0"
    if (value == Math.floor(value) && Math.abs(value) <= MAX_SAFE_INTEGER_DOUBLE) {
        return value.toLong().toString()
    }
    return value.toString()
}

/** A JSON number primitive rendered the way `JSON.stringify` would render [value]. */
internal fun jsNumber(value: Double): JsonPrimitive =
    if (value == Math.floor(value) && !value.isInfinite() && Math.abs(value) <= MAX_SAFE_INTEGER_DOUBLE) {
        JsonPrimitive(value.toLong())
    } else {
        JsonPrimitive(value)
    }

internal fun jsNumber(value: Long): JsonPrimitive = JsonPrimitive(value)
