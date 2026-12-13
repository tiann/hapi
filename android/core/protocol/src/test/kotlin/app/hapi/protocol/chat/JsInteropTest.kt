package app.hapi.protocol.chat

import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive

/**
 * [appendJsQuoted] against `JSON.stringify`'s string escaping — the export
 * JSON outlet and the chat pipeline's `safeStringify` both ride on it.
 */
class JsInteropTest {

    private fun quoted(text: String): String = StringBuilder().also { appendJsQuoted(it, text) }.toString()

    @Test
    fun `unpaired surrogates are escaped the way JSON stringify does`() {
        assertEquals(""""a😀b"""", quoted("a😀b"))
        assertEquals("\"\\ud83d\"", quoted("\ud83d"))
        assertEquals("\"\\ud83da\"", quoted("\ud83da"))
        assertEquals("\"a\\ud83d\"", quoted("a\ud83d"))
        assertEquals("\"\\ude00 b\"", quoted("\ude00 b"))
        // Low before high: nothing pairs either way round.
        assertEquals("\"\\ude00\\ud83d\"", quoted("\ude00\ud83d"))
    }

    @Test
    fun `escaped text is pure ASCII and decodes back to the same code units`() {
        val text = "split \ud83d and \ude00, pair 😀"
        val quoted = quoted(text)
        assertEquals(quoted, String(quoted.toByteArray(Charsets.UTF_8), Charsets.UTF_8))
        assertEquals(text, HapiJson.parseToJsonElement(quoted).jsonPrimitive.content)
    }

    @Test
    fun `object keys escape the same way`() {
        val text = safeStringify(JsonObject(mapOf("\ud83d" to JsonPrimitive(1))))
        assertEquals("{\n  \"\\ud83d\": 1\n}", text)
    }
}
