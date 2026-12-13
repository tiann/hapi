package app.hapi.protocol.voice

import app.hapi.protocol.wire.DecryptedMessage
import app.hapi.protocol.wire.HapiJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * The Kotlin port against the web's own output: every case here was produced
 * by the web's modules (`bun android/scripts/voice-context-golden.ts` writes
 * `src/test/resources/voice/context-golden.json` from
 * `web/src/realtime/hooks/contextFormatters.ts` and `voiceContextPlan.ts`), so
 * the context a native voice session pushes is the one the web pushes for the
 * same messages, session and pending requests — byte for byte.
 */
class VoiceContextGoldenTest {

    private val golden: JsonObject by lazy {
        val stream = checkNotNull(
            VoiceContextGoldenTest::class.java.getResourceAsStream("/voice/context-golden.json"),
        ) { "voice/context-golden.json is missing from the test resources" }
        stream.use { Json.parseToJsonElement(it.readBytes().decodeToString()).jsonObject }
    }

    private fun JsonElement.string(): String = jsonPrimitive.content

    private fun JsonElement.stringOrNullValue(): String? =
        if (this is JsonNull) null else jsonPrimitive.content

    private fun messageOf(raw: JsonObject): DecryptedMessage = DecryptedMessage(
        id = raw.getValue("id").string(),
        seq = if (raw["seq"] == null || raw["seq"] is JsonNull) null else raw.getValue("seq").string().toLong(),
        content = raw.getValue("content"),
        createdAt = 0L,
    )

    private fun messagesOf(array: JsonElement): List<DecryptedMessage> =
        array.jsonArray.map { messageOf(it.jsonObject) }

    @Test
    fun `agent labels are the web's`() {
        val labels = golden.getValue("agentLabels").jsonObject
        for ((flavor, expected) in labels) {
            val actual = VoiceContextFormatters.agentLabel(if (flavor == "missing") null else flavor)
            assertEquals(expected.string(), actual, "agentLabel($flavor)")
        }
    }

    @Test
    fun `a message formats exactly as the web formats it`() {
        val cases = golden.getValue("messages").jsonArray
        assertTrue(cases.size >= 15, "the golden carries ${cases.size} message cases")
        for (case in cases) {
            val obj = case.jsonObject
            val id = obj.getValue("id").string()
            val message = messageOf(obj.getValue("message").jsonObject)
            val expected = obj.getValue("expected").stringOrNullValue()
            assertEquals(expected, VoiceContextFormatters.message(message, "Claude"), id)
        }
    }

    @Test
    fun `session context is the web's, case by case`() {
        val cases = golden.getValue("sessions").jsonArray
        assertTrue(cases.size >= 3, "the golden carries ${cases.size} session cases")
        for (case in cases) {
            val obj = case.jsonObject
            val id = obj.getValue("id").string()
            val sessionRaw = obj.getValue("session").jsonObject
            val session = VoiceContextSession(
                id = sessionRaw.getValue("id").string(),
                projectPath = sessionRaw.getValue("projectPath").stringOrNullValue(),
                title = sessionRaw.getValue("title").stringOrNullValue(),
                agentLabel = obj.getValue("agentLabel").string(),
            )
            val messages = messagesOf(obj.getValue("messages"))
            val expected = obj.getValue("expected").jsonObject

            assertEquals(
                expected.getValue("sessionFull").string(),
                VoiceContextFormatters.sessionFull(session, messages, session.agentLabel),
                "$id sessionFull",
            )
            assertEquals(
                expected.getValue("history").string(),
                VoiceContextFormatters.history(session.id, messages, session.agentLabel),
                "$id history",
            )
            assertEquals(
                expected.getValue("newMessages").stringOrNullValue(),
                VoiceContextFormatters.newMessages(session.id, messages, session.agentLabel),
                "$id newMessages",
            )
            assertEquals(
                expected.getValue("lastAssistantSpeakable").stringOrNullValue(),
                VoiceContextFormatters.lastAssistantSpeakable(messages),
                "$id lastAssistantSpeakable",
            )

            val plan = VoiceContextFormatters.sessionPlan(session, messages, session.agentLabel)
            val expectedPlan = expected.getValue("plan").jsonObject
            assertEquals(expectedPlan.getValue("bootstrap").string(), plan.bootstrap, "$id bootstrap")
            assertEquals(
                expectedPlan.getValue("streamChunks").jsonArray.map { it.string() },
                plan.streamChunks,
                "$id streamChunks",
            )
            assertEquals(expectedPlan.getValue("truncated").jsonPrimitive.content.toBoolean(), plan.truncated, "$id truncated")
            assertEquals(
                expectedPlan.getValue("totalMessages").jsonPrimitive.content.toInt(),
                plan.totalMessages,
                "$id totalMessages",
            )
            assertEquals(
                expectedPlan.getValue("messagesInBootstrap").jsonPrimitive.content.toInt(),
                plan.messagesInBootstrap,
                "$id messagesInBootstrap",
            )
            assertEquals(
                expectedPlan.getValue("messagesStreamed").jsonPrimitive.content.toInt(),
                plan.messagesStreamed,
                "$id messagesStreamed",
            )
            assertEquals(expectedPlan.getValue("notice").stringOrNullValue(), plan.notice, "$id notice")
        }
    }

    @Test
    fun `permission requests format exactly as the web formats them`() {
        val cases = golden.getValue("permissions").jsonArray
        for (case in cases) {
            val obj = case.jsonObject
            val arguments: JsonElement? = obj["arguments"]?.takeUnless { it is JsonNull }
            assertEquals(
                obj.getValue("expected").string(),
                VoiceContextFormatters.permissionRequest(
                    sessionId = obj.getValue("sessionId").string(),
                    requestId = obj.getValue("requestId").string(),
                    toolName = obj.getValue("toolName").string(),
                    toolArguments = arguments,
                    agentLabel = obj.getValue("agentLabel").string(),
                ),
                obj.getValue("id").string(),
            )
        }
    }

    @Test
    fun `the ready event is the web's`() {
        val cases = golden.getValue("ready").jsonArray
        for (case in cases) {
            val obj = case.jsonObject
            assertEquals(
                obj.getValue("expected").string(),
                VoiceContextFormatters.readyEvent(
                    sessionId = obj.getValue("sessionId").string(),
                    lastAssistantText = obj.getValue("lastAssistantText").stringOrNullValue(),
                ),
                obj.getValue("id").string(),
            )
        }
    }

    @Test
    fun `a connect payload carries the history, the bootstrap, the pending requests and the ready line`() {
        val history = messagesOf(
            HapiJson.parseToJsonElement(
                """
                [
                    {"id":"m1","seq":1,"content":{"role":"user","content":[{"type":"text","text":"Fix the failing tests"}]}},
                    {"id":"m2","seq":2,"content":{"role":"agent","content":[{"type":"text","text":"Running the suite now."}]}}
                ]
                """.trimIndent(),
            ),
        )
        val context = VoiceSessionContext(
            session = VoiceContextSession(
                id = "sess_voice_1",
                projectPath = "/repo",
                title = "Ship P6d voice context",
                agentLabel = "Claude",
            ),
            messages = history,
            pendingRequests = listOf(
                VoiceContextPermissionRequest(
                    requestId = "req_1",
                    toolName = "Bash",
                    arguments = HapiJson.parseToJsonElement("""{"command":"bun test"}"""),
                ),
            ),
            thinking = false,
        )
        val connect = VoiceContextFormatters.connectContext(context)
        assertEquals(emptyList(), connect.streamChunks, "two messages still fit in the bootstrap")
        assertTrue(connect.bootstrap.startsWith("THIS IS AN ACTIVE SESSION."))
        assertTrue(connect.bootstrap.endsWith("## Recent messages\n\n" + voiceFormattedPair()))
        assertEquals(listOf(VoiceContextFormatters.permissionRequest("sess_voice_1", "req_1", "Bash", HapiJson.parseToJsonElement("""{"command":"bun test"}"""), "Claude")), connect.pendingRequests)
        assertEquals(
            VoiceContextFormatters.readyEvent("sess_voice_1", "Running the suite now."),
            connect.ready,
        )
        assertEquals(
            listOf(connect.bootstrap) + connect.pendingRequests + listOfNotNull(connect.ready),
            connect.silentContexts,
        )

        // While the agent is still thinking there is nothing "finished" to report.
        val busy = VoiceContextFormatters.connectContext(context.copy(thinking = true))
        assertEquals(null, busy.ready)
    }

    private fun voiceFormattedPair(): String = listOf(
        VoiceContextFormatters.message(historyMessage(1, "user", "Fix the failing tests"), "Claude")!!,
        VoiceContextFormatters.message(historyMessage(2, "agent", "Running the suite now."), "Claude")!!,
    ).joinToString("\n\n")

    private fun historyMessage(seq: Long, role: String, text: String): DecryptedMessage = DecryptedMessage(
        id = "m$seq",
        seq = seq,
        content = HapiJson.parseToJsonElement(
            """{"role":"$role","content":[{"type":"text","text":"$text"}]}""",
        ),
        createdAt = 0L,
    )
}