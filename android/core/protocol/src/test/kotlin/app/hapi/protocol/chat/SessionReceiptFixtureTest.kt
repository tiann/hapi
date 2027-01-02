package app.hapi.protocol.chat

import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Test
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Conformance with `shared/fixtures/receipts/`: reading a `[hapi receipt]`
 * message gives what the web's parser gives.
 */
class SessionReceiptFixtureTest {
    private val documents = File(ChatFixtureTest.fixturesDir, "receipts")
        .listFiles { file -> file.name.endsWith(".json") }.orEmpty()
        .associate { it.name to HapiJson.parseToJsonElement(it.readText()) as JsonObject }

    private fun JsonObject.text() = getValue("text").jsonPrimitive.content

    @Test
    fun `reads every fixture like the web`() {
        assertTrue(documents.isNotEmpty(), "no receipt fixtures on disk")
        for ((name, document) in documents) {
            assertTrue(document.getValue("fixtureVersion").jsonPrimitive.int <= ChatFixtureTest.SUPPORTED_FIXTURE_VERSION, name)
            assertEquals(document.getValue("expected"), project(parseSessionReceiptMessage(document.text())), name)
        }
    }

    @Test
    fun `only messages from the hub are receipts`() {
        val text = documents.getValue("single-reply.json").text()
        fun block(sentFrom: String?) = UserTextBlock(
            id = "u", localId = null, createdAt = 0, invokedAt = null, text = text, attachments = null, status = null,
            originalText = null, meta = sentFrom?.let { buildJsonObject { put("sentFrom", it) } },
        )
        assertNotNull(block("hapi-system").sessionReceipt)
        assertNull(block("webapp").sessionReceipt)
        assertNull(block(null).sessionReceipt)
    }

    private fun project(receipt: SessionReceipt?): JsonElement {
        if (receipt == null) return JsonNull
        return buildJsonObject {
            put("childSessionId", receipt.childSessionId)
            put("childName", receipt.childName)
            put("covers", receipt.covers)
            putJsonArray("replies") {
                receipt.replies.forEach { reply ->
                    addJsonObject {
                        put("text", reply.text)
                        put("truncated", reply.truncated)
                    }
                }
            }
            putJsonArray("unanswered") {
                receipt.unanswered.forEach { outcome ->
                    addJsonObject {
                        when (outcome) {
                            SessionReceipt.Unanswered.NoReply -> put("type", "no-reply")
                            SessionReceipt.Unanswered.Canceled -> put("type", "canceled")
                            is SessionReceipt.Unanswered.Died -> {
                                put("type", "died")
                                put("reason", outcome.reason)
                            }
                        }
                    }
                }
            }
        }
    }
}
