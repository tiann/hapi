package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive

class VoiceWireTest {

    @Test
    fun `credentials update omits absent and serializes null when clearing`() {
        val obj = TranscriptionCredentialsUpdate(
            openaiApiKey = OptionalField.Present(null),
            elevenlabsApiKey = OptionalField.Present("el-secret"),
            elevenLabsMaxDurationSeconds = OptionalField.Present(900),
        ).toJsonObject()

        assertEquals(JsonNull, obj["openaiApiKey"])
        assertEquals(JsonPrimitive("el-secret"), obj["elevenlabsApiKey"])
        assertEquals(JsonPrimitive(900), obj["elevenLabsMaxDurationSeconds"])
        assertNull(obj["groqApiKey"])
    }

    @Test
    fun `voice backend label maps known backends`() {
        assertEquals("ElevenLabs", VoiceCatalogs.backendLabel("elevenlabs"))
        assertEquals("Gemini Live", VoiceCatalogs.backendLabel("gemini-live"))
        assertEquals("Qwen Realtime", VoiceCatalogs.backendLabel("qwen-realtime"))
    }
}
