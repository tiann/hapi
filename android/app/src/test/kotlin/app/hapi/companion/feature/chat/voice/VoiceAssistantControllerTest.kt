package app.hapi.companion.feature.chat.voice

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.composer.DictationPrefs
import app.hapi.companion.feature.settings.InMemoryVoicePrefs
import app.hapi.companion.feature.settings.VoicePrefs
import app.hapi.companion.feature.settings.VoicePersonalityPreset
import app.hapi.companion.feature.settings.VoiceSettings
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.VoiceApi
import app.hapi.protocol.voice.DEFAULT_VOICE_CHARACTER
import app.hapi.protocol.voice.VoiceBackendKind
import app.hapi.protocol.voice.VoicePersonalityPresetId
import app.hapi.protocol.voice.buildResolvedVoiceSystemPrompt
import app.hapi.protocol.voice.getPresetDeliverySnippet
import app.hapi.protocol.voice.truncatePromptForProxy
import app.hapi.protocol.voice.utf8ByteLength
import app.hapi.protocol.wire.GeminiTokenResponse
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.QwenTokenResponse
import app.hapi.protocol.wire.TranscriptionCredentialStatus
import app.hapi.protocol.wire.TranscriptionCredentialsUpdate
import app.hapi.protocol.wire.VoiceBackendResponse
import app.hapi.protocol.wire.VoiceTokenResponse
import app.hapi.protocol.wire.VoicesResponse
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import app.hapi.protocol.voice.VoiceContextPermissionRequest
import app.hapi.protocol.voice.VoiceContextSession
import app.hapi.protocol.voice.VoiceSessionContext
import app.hapi.protocol.wire.DecryptedMessage
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

private class FakeVaVoiceApi(
    var backendRes: VoiceBackendResponse = VoiceBackendResponse(backend = "gemini-live", backends = listOf("gemini-live")),
) : VoiceApi {
    override suspend fun getVoiceBackend() = backendRes
    override suspend fun getVoices() = VoicesResponse()
    override suspend fun getTranscriptionCredentials() = TranscriptionCredentialStatus()
    override suspend fun updateTranscriptionCredentials(update: TranscriptionCredentialsUpdate) = TranscriptionCredentialStatus()
    override suspend fun postVoiceToken(agentId: String?) = VoiceTokenResponse(allowed = true, token = "t")
    override suspend fun postQwenToken() = QwenTokenResponse(allowed = true, wsUrl = "/api/voice/qwen-ws")
    override suspend fun postGeminiToken() = GeminiTokenResponse(allowed = true, wsUrl = "/api/voice/gemini-ws")
}

private class FakeVaDictationPrefs : DictationPrefs {
    override val providerId: Flow<String?> = MutableStateFlow(null)
    override val language: Flow<String?> = MutableStateFlow("en-US")
    override suspend fun setProviderId(id: String?) = Unit
    override suspend fun setLanguage(code: String?) = Unit
}

private class FakeVaSocketFactory : VoiceAssistantSocketFactory {
    var connectedUrl: String? = null
    var callbacks: VoiceAssistantSocketCallbacks? = null
    val sent = mutableListOf<String>()
    var closed = false

    override fun connect(url: String, callbacks: VoiceAssistantSocketCallbacks): VoiceAssistantSocket {
        connectedUrl = url
        this.callbacks = callbacks
        callbacks.onOpen()
        return object : VoiceAssistantSocket {
            override fun sendText(text: String): Boolean {
                sent += text
                return true
            }

            override fun close(code: Int, reason: String) {
                closed = true
            }
        }
    }
}

private class FakeVaCapture : VoicePcmCapture {
    var onChunk: ((ByteArray) -> Unit)? = null
    var stopped = false
    override fun start(onChunk: (ByteArray) -> Unit) {
        this.onChunk = onChunk
    }

    override fun stop() {
        stopped = true
    }

    override fun release() {
        stopped = true
    }
}

private class FakeVaPlayback : VoicePcmPlayback {
    val played = mutableListOf<String>()
    var cleared = false
    override fun enqueueBase64(base64Pcm: String) {
        played += base64Pcm
    }

    override fun clear() {
        cleared = true
    }

    override fun release() = Unit
}


/**
 * A transport the test drives connection by connection: every `connect` gets
 * its own socket, its own callback handle and its own sent frames, so a
 * reconnect (and a discarded socket's late callbacks) can be told apart.
 */
private class RecordingVoiceSocketFactory : VoiceAssistantSocketFactory {
    class Socket(val url: String) {
        lateinit var callbacks: VoiceAssistantSocketCallbacks
        val sent = mutableListOf<String>()
        var closed = false
        /** When false the transport refuses every frame, as a backed-up socket does. */
        var acceptFrames = true
    }

    val sockets = mutableListOf<Socket>()

    val last: Socket get() = sockets.last()

    override fun connect(url: String, callbacks: VoiceAssistantSocketCallbacks): VoiceAssistantSocket {
        val socket = Socket(url)
        socket.callbacks = callbacks
        sockets += socket
        callbacks.onOpen()
        return object : VoiceAssistantSocket {
            override fun sendText(text: String): Boolean {
                if (!socket.acceptFrames) return false
                socket.sent += text
                return true
            }

            override fun close(code: Int, reason: String) {
                socket.closed = true
            }
        }
    }
}

private fun wireMessage(seq: Long, role: String, text: String): DecryptedMessage = DecryptedMessage(
    id = "m$seq",
    seq = seq,
    content = HapiJson.parseToJsonElement("""{"role":"$role","content":[{"type":"text","text":"$text"}]}"""),
    createdAt = 0L,
)

private fun sessionContext(
    messages: List<DecryptedMessage> = listOf(
        wireMessage(1, "user", "Fix the failing tests"),
        wireMessage(2, "agent", "Running the suite now."),
    ),
    pending: List<VoiceContextPermissionRequest> = emptyList(),
    thinking: Boolean = false,
    sessionId: String = "sess_voice_1",
): VoiceSessionContext = VoiceSessionContext(
    session = VoiceContextSession(
        id = sessionId,
        projectPath = "/repo",
        title = "Ship P6d voice context",
        agentLabel = "Claude",
    ),
    messages = messages,
    pendingRequests = pending,
    thinking = thinking,
)

/** The `clientContent` texts a Gemini transport was handed, with their `turnComplete`. */
private fun geminiClientTexts(sent: List<String>): List<Pair<String, Boolean>> = sent.mapNotNull { frame ->
    val obj = runCatching { HapiJson.parseToJsonElement(frame).jsonObject }.getOrNull() ?: return@mapNotNull null
    val clientContent = obj["clientContent"] as? JsonObject ?: return@mapNotNull null
    val part = (clientContent["turns"] as JsonArray)[0].jsonObject["parts"]!!.jsonArray[0].jsonObject
    val text = part["text"]!!.jsonPrimitive.content
    text to (clientContent["turnComplete"]!!.jsonPrimitive.content == "true")
}

/** Every `type` a Qwen transport was handed, in order. */
private fun qwenEventTypes(sent: List<String>): List<String> = sent.mapNotNull { frame ->
    val obj = runCatching { HapiJson.parseToJsonElement(frame).jsonObject }.getOrNull() ?: return@mapNotNull null
    obj["type"]?.jsonPrimitive?.contentOrNull
}

/** The `instructions` of every session.update frame, in order. */
private fun qwenInstructions(sent: List<String>): List<String> = sent.mapNotNull { frame ->
    val obj = runCatching { HapiJson.parseToJsonElement(frame).jsonObject }.getOrNull() ?: return@mapNotNull null
    if (obj["type"]?.jsonPrimitive?.contentOrNull != "session.update") return@mapNotNull null
    obj["session"]!!.jsonObject["instructions"]!!.jsonPrimitive.content
}

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class VoiceAssistantControllerTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `gemini live session connects streams audio plays reply and handles tool calls`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = FakeVaSocketFactory()
        val capture = FakeVaCapture()
        val playback = FakeVaPlayback()
        val sentMessages = mutableListOf<String>()
        val controller = VoiceAssistantController(
            voiceApi = FakeVaVoiceApi(),
            voicePrefs = InMemoryVoicePrefs(VoiceSettings(geminiVoiceId = "Aoede", proactiveOpening = true)),
            dictationPrefs = FakeVaDictationPrefs(),
            baseUrlProvider = { "https://hub.example.test" },
            credentialProvider = { "credential-123" },
            socketFactory = sockets,
            captureFactory = { capture },
            playbackFactory = { playback },
            onSendAgentMessage = { msg -> sentMessages += msg; true },
            onResolvePermission = { _, _ -> },
            scope = backgroundScope,
        )

        controller.start("Fix tests", "Working on unit tests")
        assertTrue(sockets.connectedUrl!!.startsWith("wss://hub.example.test/api/voice/gemini-ws"))
        assertTrue(sockets.connectedUrl!!.contains("voice=Aoede"))

        sockets.callbacks!!.onMessage("""{"setupComplete":{}}""")
        assertTrue(controller.state.value is VoiceAssistantState.Connected)
        assertTrue(sockets.sent.any { it.contains("[Summarize]") })

        capture.onChunk!!.invoke(byteArrayOf(1, 2, 3, 4))
        assertTrue(sockets.sent.any { it.contains("audio/pcm;rate=16000") })

        sockets.callbacks!!.onMessage("""{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm","data":"AAAA"}}]},"turnComplete":true}}""")
        assertEquals(listOf("AAAA"), playback.played)

        sockets.callbacks!!.onMessage("""{"toolCall":{"functionCalls":[{"id":"c1","name":"messageCodingAgent","args":{"message":"run gradle"}}]}}""")
        assertEquals(listOf("run gradle"), sentMessages)
        assertTrue(sockets.sent.any { it.contains("toolResponse") })

        controller.toggleMute()
        assertTrue((controller.state.value as VoiceAssistantState.Connected).muted)

        controller.stop()
        assertEquals(VoiceAssistantState.Idle, controller.state.value)
        assertTrue(sockets.closed)
        assertTrue(capture.stopped)
        Unit
    }

    @Test
    fun `gemini url carries the composed system prompt and the affective dialog switch`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = FakeVaSocketFactory()
        val settings = VoiceSettings(
            geminiVoiceId = "Aoede",
            preset = VoicePersonalityPreset.WARM,
            identity = "# Identity\n\nYou are Ada.",
        )
        val controller = VoiceAssistantController(
            voiceApi = FakeVaVoiceApi(),
            voicePrefs = InMemoryVoicePrefs(settings),
            dictationPrefs = FakeVaDictationPrefs(),
            baseUrlProvider = { "https://hub.example.test" },
            credentialProvider = { "credential-123" },
            socketFactory = sockets,
            captureFactory = { FakeVaCapture() },
            playbackFactory = { FakeVaPlayback() },
            onSendAgentMessage = { true },
            onResolvePermission = { _, _ -> },
            scope = backgroundScope,
        )

        controller.start("Fix tests", null)
        val url = URI(sockets.connectedUrl!!)
        assertEquals("/api/voice/gemini-ws", url.path)
        val query = parseQuery(url.query)
        // The web's `buildResolvedVoiceSystemPrompt` for the same layers, language and backend.
        val expected = buildResolvedVoiceSystemPrompt(settings.toPersonalityPreferences(), "en-US", VoiceBackendKind.GEMINI_LIVE)
        assertTrue(expected.contains("You are Ada."))
        // An empty character takes the default character with the warm preset's delivery text under it.
        assertTrue(expected.contains(DEFAULT_VOICE_CHARACTER))
        assertTrue(expected.contains(getPresetDeliverySnippet(VoicePersonalityPresetId.WARM)))
        val encoded = query.getValue("systemPrompt")
        assertFalse(encoded.any { it == '+' || it == '/' || it == '=' }, "base64url without padding, as the hub decodes it")
        assertEquals(expected, String(Base64.getUrlDecoder().decode(encoded), StandardCharsets.UTF_8))
        assertEquals("1", query["affectiveDialog"])
        assertEquals("Aoede", query["voice"])
        assertEquals("en-US", query["language"])
        assertEquals("credential-123", query["token"])
        Unit
    }

    @Test
    fun `affective dialog off leaves the switch out of the gemini url`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = FakeVaSocketFactory()
        val controller = VoiceAssistantController(
            voiceApi = FakeVaVoiceApi(),
            voicePrefs = InMemoryVoicePrefs(VoiceSettings(geminiAffectiveDialog = false)),
            dictationPrefs = FakeVaDictationPrefs(),
            baseUrlProvider = { "https://hub.example.test" },
            credentialProvider = { null },
            socketFactory = sockets,
            captureFactory = { FakeVaCapture() },
            playbackFactory = { FakeVaPlayback() },
            onSendAgentMessage = { true },
            onResolvePermission = { _, _ -> },
            scope = backgroundScope,
        )
        controller.start("Fix tests", null)
        assertFalse(sockets.connectedUrl!!.contains("affectiveDialog"))
        assertFalse(sockets.connectedUrl!!.contains("to" + "ken="))
        Unit
    }

    @Test
    fun `qwen session joins the context onto the composed instructions instead of replacing them`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = FakeVaSocketFactory()
        val settings = VoiceSettings(qwenVoiceId = "Cherry", preset = VoicePersonalityPreset.CALM, character = "Terse.")
        val controller = VoiceAssistantController(
            voiceApi = FakeVaVoiceApi(backendRes = VoiceBackendResponse(backend = "qwen-realtime", backends = listOf("qwen-realtime"))),
            voicePrefs = InMemoryVoicePrefs(settings),
            dictationPrefs = FakeVaDictationPrefs(),
            baseUrlProvider = { "https://hub.example.test" },
            credentialProvider = { "credential-123" },
            socketFactory = sockets,
            captureFactory = { FakeVaCapture() },
            playbackFactory = { FakeVaPlayback() },
            onSendAgentMessage = { true },
            onResolvePermission = { _, _ -> },
            scope = backgroundScope,
        )

        controller.start("Fix tests", "Working on unit tests")
        val query = parseQuery(URI(sockets.connectedUrl!!).query)
        val base = buildResolvedVoiceSystemPrompt(settings.toPersonalityPreferences(), "en-US", VoiceBackendKind.QWEN_REALTIME)
        assertTrue(base.contains("Terse."))
        assertFalse(base.contains("Speak slowly and deliberately."), "an explicit character keeps the preset's delivery text out")
        assertEquals(base, String(Base64.getUrlDecoder().decode(query.getValue("systemPrompt")), StandardCharsets.UTF_8))
        assertEquals("Cherry", query["voice"])
        assertFalse(query.containsKey("affectiveDialog"))

        // Before the hub's ack nothing is sent; the context follows session.updated, as on the web.
        assertTrue(sessionUpdateInstructions(sockets.sent).isEmpty())
        sockets.callbacks!!.onMessage("""{"type":"session.updated"}""")
        assertTrue(controller.state.value is VoiceAssistantState.Connected)

        val first = sessionUpdateInstructions(sockets.sent)
        assertEquals(1, first.size)
        assertTrue(first[0].startsWith(base), "the composed base is kept, not replaced by the bare context")
        assertEquals("$base\n\n[System Context Update] Active coding session: Fix tests\nWorking on unit tests", first[0])

        controller.sendQwenContextualUpdate("Agent finished: tests pass")
        val second = sessionUpdateInstructions(sockets.sent)
        assertEquals(2, second.size)
        assertEquals("${first[0]}\n\n[System Context Update] Agent finished: tests pass", second[1])

        controller.sendQwenContextualUpdate("Permission requested: bash")
        val third = sessionUpdateInstructions(sockets.sent)
        assertEquals(3, third.size)
        assertEquals("${second[1]}\n\n[System Context Update] Permission requested: bash", third[2])

        // Instruction-only session.update frames are the ones the hub's filter forwards to DashScope.
        for (frame in sockets.sent) {
            val obj = HapiJson.parseToJsonElement(frame).jsonObject
            if (obj["type"]?.jsonPrimitive?.contentOrNull == "session.update") {
                assertEquals(listOf("instructions"), obj["session"]!!.jsonObject.keys.toList())
            }
        }
        // The context never asks for a response: only the opener does, once.
        assertEquals(1, sockets.sent.count { it.contains("\"type\":\"response.create\"") })
        assertTrue(sockets.sent.any { it.contains("[Greet the user") })
        Unit
    }

    @Test
    fun `a long persona is trimmed to the proxy budget before encoding`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = FakeVaSocketFactory()
        val controller = VoiceAssistantController(
            voiceApi = FakeVaVoiceApi(),
            voicePrefs = InMemoryVoicePrefs(VoiceSettings(identity = "é".repeat(9_000))),
            dictationPrefs = FakeVaDictationPrefs(),
            baseUrlProvider = { "https://hub.example.test" },
            credentialProvider = { "credential-123" },
            socketFactory = sockets,
            captureFactory = { FakeVaCapture() },
            playbackFactory = { FakeVaPlayback() },
            onSendAgentMessage = { true },
            onResolvePermission = { _, _ -> },
            scope = backgroundScope,
        )
        controller.start("Fix tests", null)
        val decoded = String(Base64.getUrlDecoder().decode(parseQuery(URI(sockets.connectedUrl!!).query).getValue("systemPrompt")), StandardCharsets.UTF_8)
        val expected = buildResolvedVoiceSystemPrompt(VoiceSettings(identity = "é".repeat(9_000)).toPersonalityPreferences(), "en-US", VoiceBackendKind.GEMINI_LIVE)
        assertTrue(utf8ByteLength(expected) > 9_000)
        assertEquals(truncatePromptForProxy(expected), decoded)
        // At most the replacement character of a cut sequence over the 9 000-byte budget.
        assertTrue(utf8ByteLength(decoded) <= 9_004)
        assertTrue(decoded.startsWith("# CRITICAL RULE - Tool Usage"))
        Unit
    }


    // ---------------------------------------------------------------------
    // A. The realtime context pipeline (web `voiceHooks` + `contextFormatters`)
    // ---------------------------------------------------------------------

    @Test
    fun `the connect payload carries the session history the pending requests and the ready line`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val context = sessionContext(
            messages = listOf(
                wireMessage(1, "user", "Fix the failing tests"),
                wireMessage(2, "agent", "Running the suite now."),
                wireMessage(3, "agent", "All green."),
            ),
            pending = listOf(VoiceContextPermissionRequest("req_bash", "Bash", HapiJson.parseToJsonElement("""{"command":"bun test"}"""))),
        )
        val controller = geminiController(sockets, contextProvider = { context })

        controller.start("Fix tests", "Working on unit tests")
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")

        val silent = geminiClientTexts(sockets.last.sent).filter { !it.second }
        // Web `deliverVoiceSessionContextAfterConnect`: the deferred history first, then the bootstrap.
        assertTrue(silent[0].first.startsWith("[Context] [Session history]\nUser sent message: \n<text>Fix the failing tests</text>"))
        assertTrue(silent[1].first.startsWith("[Context] THIS IS AN ACTIVE SESSION."))
        assertTrue(silent[1].first.contains("# Session ID: sess_voice_1"))
        assertTrue(silent[1].first.contains("# Project path: /repo"))
        assertTrue(silent[1].first.contains("# Session summary:\nShip P6d voice context"))
        // The last two messages ride in the bootstrap (web BOOTSTRAP_RECENT_MESSAGES).
        assertTrue(silent[1].first.contains("## Recent messages"))
        assertTrue(silent[1].first.contains("Claude: \n<text>All green.</text>"))
        // The pending request, with the id the permission tool will resolve.
        assertTrue(silent[2].first.contains("<request_id>req_bash</request_id>"))
        // The agent is idle: the ready line rides along, silently.
        assertTrue(silent[3].first.contains("The coding agent finished working in session: sess_voice_1"))
        assertTrue(silent[3].first.contains("<text>All green.</text>"))
        // Then the opener, spoken once.
        val spoken = geminiClientTexts(sockets.last.sent).filter { it.second }
        assertEquals(1, spoken.size)
        assertTrue(spoken[0].first.contains("[Greet the user"))
        Unit
    }

    @Test
    fun `the prepared context's notice is kept for the settings card and cleared when there is none`(): Unit =
        runTest(UnconfinedTestDispatcher()) {
            val prefs = InMemoryVoicePrefs(VoiceSettings(geminiVoiceId = "Aoede"))
            // Five messages: the last two ride in the bootstrap, three are streamed after connect.
            val five = sessionContext(messages = (1..5).map { seq ->
                wireMessage(seq.toLong(), if (seq % 2 == 0) "agent" else "user", "message $seq")
            })
            val first = geminiController(RecordingVoiceSocketFactory(), contextProvider = { five }, prefs = prefs)
            assertEquals(null, prefs.settings.first().contextNotice, "nothing prepared yet")
            // Stored when the context is prepared — before the transport's handshake, as the web does.
            first.start("Fix tests", null)
            val notice = prefs.settings.first().contextNotice
            assertTrue(notice != null && notice.startsWith("Streaming 1 context update(s) after connect (3 older messages)."), "notice was: $notice")
            first.stop()

            // A long message overflows the bootstrap's 4 000-byte context budget: the notice says so too.
            val long = sessionContext(
                messages = listOf(
                    wireMessage(1, "user", "x".repeat(6_000)),
                    wireMessage(2, "agent", "ok"),
                ),
            )
            val second = geminiController(RecordingVoiceSocketFactory(), contextProvider = { long }, prefs = prefs)
            second.start("Fix tests", null)
            assertTrue(
                prefs.settings.first().contextNotice.orEmpty().contains("Some session context was shortened to fit voice wire limits."),
                "notice was: ${prefs.settings.first().contextNotice}",
            )
            second.stop()

            // A session whose history rode in whole has nothing to say: the key is cleared, as the web removes it.
            val quiet = geminiController(RecordingVoiceSocketFactory(), contextProvider = { sessionContext() }, prefs = prefs)
            quiet.start("Fix tests", null)
            assertEquals(null, prefs.settings.first().contextNotice)
            quiet.stop()
            Unit
        }

    @Test
    fun `a thinking session sends no ready line`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val controller = geminiController(sockets, contextProvider = { sessionContext(thinking = true) })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")

        val silentText = geminiClientTexts(sockets.last.sent).filter { !it.second }.joinToString("\n") { it.first }
        assertFalse(silentText.contains("finished working in session"))
        Unit
    }

    @Test
    fun `new messages arrive as silent context`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val first = sessionContext()
        var context = first
        val controller = geminiController(sockets, contextProvider = { context })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        val before = sockets.last.sent.size

        context = sessionContext(
            messages = first.messages + wireMessage(3, "agent", "Tests pass."),
        )
        controller.onContextChanged(context)

        val added = geminiClientTexts(sockets.last.sent.drop(before))
        assertEquals(1, added.size)
        assertFalse(added[0].second, "web `onMessages` is a contextual update, not a turn")
        assertTrue(added[0].first.startsWith("[Context] New messages in session: sess_voice_1"))
        assertTrue(added[0].first.contains("<text>Tests pass.</text>"))
        Unit
    }

    @Test
    fun `the agent finishing is quiet context`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        var context = sessionContext(thinking = true)
        val controller = geminiController(sockets, contextProvider = { context })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        val before = sockets.last.sent.size

        context = sessionContext(thinking = false)
        controller.onContextChanged(context)

        val added = geminiClientTexts(sockets.last.sent.drop(before))
        assertEquals(1, added.size)
        assertFalse(added[0].second, "web `onReady` without the proactive flag stays silent")
        assertTrue(added[0].first.contains("The coding agent finished working in session: sess_voice_1"))
        assertTrue(added[0].first.contains("<text>Running the suite now.</text>"))
        Unit
    }

    @Test
    fun `a qwen session whispers new messages and the ready edge, never a response`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        var context = sessionContext(thinking = true)
        val controller = qwenController(sockets, contextProvider = { context })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"type":"session.updated"}""")
        val before = sockets.last.sent.size

        context = sessionContext(
            messages = context.messages + wireMessage(3, "agent", "All green."),
            thinking = false,
        )
        controller.onContextChanged(context)

        val added = sockets.last.sent.drop(before)
        // Two instruction appends (the message and the ready line), no response.create.
        assertEquals(listOf("session.update", "session.update"), qwenEventTypes(added))
        val instructions = qwenInstructions(added)
        assertTrue(instructions[0].endsWith("[System Context Update] New messages in session: sess_voice_1\n\nClaude: \n<text>All green.</text>"))
        assertTrue(instructions[1].endsWith("[System Context Update] The coding agent finished working in session: sess_voice_1. Summarize this for the human immediately:\n<text>All green.</text>"))
        Unit
    }

    // ---------------------------------------------------------------------
    // Permission tool contract (web `realtimeClientTools.processPermissionRequest`)
    // ---------------------------------------------------------------------

    @Test
    fun `a permission decision goes to the first pending request and names it back`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val resolved = mutableListOf<Pair<String, Boolean>>()
        val context = sessionContext(
            pending = listOf(
                VoiceContextPermissionRequest("req_first", "Bash", HapiJson.parseToJsonElement("""{"command":"bun test"}""")),
                VoiceContextPermissionRequest("req_second", "Read", HapiJson.parseToJsonElement("""{"path":"/repo/x"}""")),
            ),
        )
        val controller = geminiController(
            sockets,
            contextProvider = { context },
            onResolvePermission = { requestId, allow -> resolved += requestId to allow },
        )

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        // The schema carries only `decision` (web `VOICE_TOOLS`): no requestId is sent.
        sockets.last.callbacks.onMessage("""{"toolCall":{"functionCalls":[{"id":"c1","name":"processPermissionRequest","args":{"decision":"allow"}}]}}""")
        runCurrent()

        assertEquals(listOf("req_first" to true), resolved)
        val response = toolResponse(sockets.last.sent)
        assertEquals("done (request_id: req_first, decision: allow) [DO NOT say anything else, simply say 'done']", response)
        Unit
    }

    @Test
    fun `a request id the model names is honoured while it is pending`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val resolved = mutableListOf<Pair<String, Boolean>>()
        val context = sessionContext(
            pending = listOf(
                VoiceContextPermissionRequest("req_first", "Bash"),
                VoiceContextPermissionRequest("req_second", "Read"),
            ),
        )
        val controller = geminiController(
            sockets,
            contextProvider = { context },
            onResolvePermission = { requestId, allow -> resolved += requestId to allow },
        )

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        // The context prints request ids, so the model may echo one back.
        sockets.last.callbacks.onMessage("""{"toolCall":{"functionCalls":[{"id":"c1","name":"processPermissionRequest","args":{"decision":"deny","requestId":"req_second"}}]}}""")
        runCurrent()

        assertEquals(listOf("req_second" to false), resolved)
        assertTrue(toolResponse(sockets.last.sent)!!.contains("request_id: req_second"))
        Unit
    }

    @Test
    fun `a permission decision with nothing pending says so`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val resolved = mutableListOf<Pair<String, Boolean>>()
        val controller = geminiController(
            sockets,
            contextProvider = { sessionContext() },
            onResolvePermission = { requestId, allow -> resolved += requestId to allow },
        )

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        sockets.last.callbacks.onMessage("""{"toolCall":{"functionCalls":[{"id":"c1","name":"processPermissionRequest","args":{"decision":"allow"}}]}}""")
        runCurrent()

        assertEquals(emptyList(), resolved)
        assertEquals("error (no active permission request)", toolResponse(sockets.last.sent))
        Unit
    }

    @Test
    fun `an unknown decision is refused before it reached the hub`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val resolved = mutableListOf<Pair<String, Boolean>>()
        val controller = geminiController(
            sockets,
            contextProvider = { sessionContext(pending = listOf(VoiceContextPermissionRequest("req_first", "Bash"))) },
            onResolvePermission = { requestId, allow -> resolved += requestId to allow },
        )

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        sockets.last.callbacks.onMessage("""{"toolCall":{"functionCalls":[{"id":"c1","name":"processPermissionRequest","args":{"decision":"maybe"}}]}}""")
        runCurrent()

        assertEquals(emptyList(), resolved)
        assertEquals("error (invalid decision parameter, expected 'allow' or 'deny')", toolResponse(sockets.last.sent))
        Unit
    }

    @Test
    fun `a new permission request is announced out loud`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        var context = sessionContext()
        val controller = geminiController(sockets, contextProvider = { context })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        val before = sockets.last.sent.size

        context = sessionContext(
            pending = listOf(VoiceContextPermissionRequest("req_bash", "Bash", HapiJson.parseToJsonElement("""{"command":"bun test"}"""))),
        )
        controller.onContextChanged(context)

        val added = geminiClientTexts(sockets.last.sent.drop(before))
        assertEquals(1, added.size)
        assertTrue(added[0].second, "web `reportTextUpdate`: Gemini is asked for a turn (turnComplete = true)")
        assertTrue(added[0].first.startsWith("Claude is requesting permission to use Bash (session sess_voice_1):"))
        assertTrue(added[0].first.contains("<request_id>req_bash</request_id>"))
        Unit
    }

    @Test
    fun `a qwen session answers a new permission request with response create`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        var context = sessionContext()
        val controller = qwenController(sockets, contextProvider = { context })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"type":"session.updated"}""")
        val before = sockets.last.sent.size

        context = sessionContext(pending = listOf(VoiceContextPermissionRequest("req_bash", "Bash")))
        controller.onContextChanged(context)

        val added = sockets.last.sent.drop(before)
        assertEquals(listOf("conversation.item.create", "response.create"), qwenEventTypes(added))
        assertTrue(added[0].contains("Claude is requesting permission to use Bash"))
        Unit
    }

    // ---------------------------------------------------------------------
    // B. Transport robustness (web `voiceTransport` + the backend sessions)
    // ---------------------------------------------------------------------

    @Test
    fun `a handshake that never completes backs off three times and ends in a detailed error`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val controller = geminiController(sockets, contextProvider = { sessionContext() })

        controller.start("Fix tests", null)
        assertEquals(1, sockets.sockets.size)

        // 10s with no setupComplete: the handshake times out and is retried.
        advanceTimeBy(10_000); runCurrent()
        assertTrue(controller.state.value is VoiceAssistantState.Connecting)
        assertTrue(sockets.sockets[0].closed)
        assertEquals(1, sockets.sockets.size, "the retry waits out its backoff")

        advanceTimeBy(1_000); runCurrent()
        assertEquals(2, sockets.sockets.size, "first reconnect after 1s")
        advanceTimeBy(10_000); runCurrent()
        advanceTimeBy(2_000); runCurrent()
        assertEquals(3, sockets.sockets.size, "second reconnect after 2s")
        advanceTimeBy(10_000); runCurrent()
        advanceTimeBy(4_000); runCurrent()
        assertEquals(4, sockets.sockets.size, "third reconnect after 4s")
        advanceTimeBy(10_000); runCurrent()

        val error = controller.state.value as VoiceAssistantState.Error
        assertEquals(VoiceAssistantState.ErrorKind.FAILED, error.kind)
        assertEquals(
            "Voice connection failed after 3 reconnect attempts: handshake timed out after 10s",
            error.detail,
        )
        assertEquals(4, sockets.sockets.size, "three reconnects, no more")
        Unit
    }

    @Test
    fun `a model turn without its turnComplete reopens the microphone after the watchdog`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val capture = FakeVaCapture()
        val controller = geminiController(sockets, capture = capture, contextProvider = { sessionContext() })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")

        capture.onChunk!!.invoke(byteArrayOf(1, 2))
        assertEquals(1, audioFrames(sockets.last.sent).size)

        // The model starts a turn and never says it finished.
        sockets.last.callbacks.onMessage("""{"serverContent":{"modelTurn":{"parts":[{"inlineData":{"mimeType":"audio/pcm","data":"AAAA"}}]}}}""")
        assertTrue((controller.state.value as VoiceAssistantState.Connected).modelSpeaking)
        capture.onChunk!!.invoke(byteArrayOf(3, 4))
        assertEquals(1, audioFrames(sockets.last.sent).size, "uplink audio is gated while the model speaks")

        advanceTimeBy(15_000); runCurrent()
        assertFalse((controller.state.value as VoiceAssistantState.Connected).modelSpeaking)
        capture.onChunk!!.invoke(byteArrayOf(5, 6))
        assertEquals(2, audioFrames(sockets.last.sent).size, "the watchdog gives the microphone back")
        Unit
    }

    @Test
    fun `a discarded socket's late callbacks cannot end the live session`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val controller = geminiController(sockets, contextProvider = { sessionContext() })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        assertTrue(controller.state.value is VoiceAssistantState.Connected)
        val first = sockets.last

        // A newer session replaces the old one before its socket reports anything.
        controller.start("Fix tests", null)
        assertEquals(2, sockets.sockets.size)
        val second = sockets.last

        // The old socket's late close/failure must not touch the session that replaced it.
        first.callbacks.onClosed("stale close")
        first.callbacks.onFailure("stale failure")
        assertTrue(controller.state.value is VoiceAssistantState.Connecting)
        assertEquals(2, sockets.sockets.size, "no reconnect was scheduled off the stale socket")

        // The live socket still works: its setup completes and audio flows.
        second.callbacks.onMessage("""{"setupComplete":{}}""")
        assertTrue(controller.state.value is VoiceAssistantState.Connected)
        Unit
    }

    @Test
    fun `a socket that drops after the handshake reconnects without re-greeting`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val controller = geminiController(sockets, contextProvider = { sessionContext() })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        val first = sockets.last
        assertEquals(1, geminiClientTexts(first.sent).count { it.second }, "one greeting on the first connect")

        first.callbacks.onClosed("network went away")
        assertTrue(controller.state.value is VoiceAssistantState.Connecting)
        advanceTimeBy(1_000); runCurrent()
        assertEquals(2, sockets.sockets.size)

        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        assertTrue(controller.state.value is VoiceAssistantState.Connected)
        assertEquals(0, geminiClientTexts(sockets.last.sent).count { it.second }, "a reconnect does not re-greet")
        // The context is replayed on every setup (web `deliverVoiceSessionContextAfterConnect`).
        assertTrue(geminiClientTexts(sockets.last.sent).any { it.first.startsWith("[Context] THIS IS AN ACTIVE SESSION.") })
        Unit
    }

    @Test
    fun `a refused uplink frame is dropped instead of queued`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sockets = RecordingVoiceSocketFactory()
        val capture = FakeVaCapture()
        val controller = geminiController(sockets, capture = capture, contextProvider = { sessionContext() })

        controller.start("Fix tests", null)
        sockets.last.callbacks.onMessage("""{"setupComplete":{}}""")
        val sentBefore = sockets.last.sent.size

        sockets.last.acceptFrames = false
        repeat(3) { capture.onChunk!!.invoke(byteArrayOf(1)) }
        assertEquals(3, controller.droppedUplinkFrames)
        assertEquals(sentBefore, sockets.last.sent.size)

        sockets.last.acceptFrames = true
        capture.onChunk!!.invoke(byteArrayOf(2))
        assertEquals(1, audioFrames(sockets.last.sent.drop(sentBefore)).size)
        assertEquals(3, controller.droppedUplinkFrames, "nothing was replayed out of a queue")
        Unit
    }


    @Test
    fun `a peer close reaches the controller once, not as both onClosing and onClosed`() {
        val server = MockWebServer()
        server.enqueue(
            MockResponse().withWebSocketUpgrade(
                object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        webSocket.close(1000, "server says bye")
                    }
                },
            ),
        )
        server.start()
        try {
            val closes = AtomicInteger(0)
            val failures = AtomicInteger(0)
            val opened = CountDownLatch(1)
            val settled = CountDownLatch(1)
            val factory = OkHttpVoiceAssistantSocketFactory(OkHttpClient())
            factory.connect(
                server.url("/api/voice/gemini-ws").toString().replaceFirst("http://", "ws://"),
                object : VoiceAssistantSocketCallbacks {
                    override fun onOpen() {
                        opened.countDown()
                    }

                    override fun onMessage(text: String) = Unit

                    override fun onClosed(reason: String?) {
                        closes.incrementAndGet()
                        settled.countDown()
                    }

                    override fun onFailure(message: String?) {
                        failures.incrementAndGet()
                        settled.countDown()
                    }
                },
            )
            assertTrue(opened.await(5, TimeUnit.SECONDS))
            assertTrue(settled.await(5, TimeUnit.SECONDS))
            // Give a second report (the duplicate `onClosed`) time to arrive.
            Thread.sleep(200)
            assertEquals(1, closes.get(), "one close, one report")
            assertEquals(0, failures.get())
        } finally {
            server.shutdown()
        }
    }

    private fun TestScope.geminiController(
        sockets: RecordingVoiceSocketFactory,
        capture: FakeVaCapture = FakeVaCapture(),
        contextProvider: () -> VoiceSessionContext?,
        onResolvePermission: suspend (String, Boolean) -> Unit = { _, _ -> },
        prefs: VoicePrefs = InMemoryVoicePrefs(VoiceSettings(geminiVoiceId = "Aoede")),
    ): VoiceAssistantController = VoiceAssistantController(
        voiceApi = FakeVaVoiceApi(),
        voicePrefs = prefs,
        dictationPrefs = FakeVaDictationPrefs(),
        baseUrlProvider = { "https://hub.example.test" },
        credentialProvider = { "credential-123" },
        socketFactory = sockets,
        captureFactory = { capture },
        playbackFactory = { FakeVaPlayback() },
        onSendAgentMessage = { true },
        onResolvePermission = onResolvePermission,
        scope = backgroundScope,
        contextProvider = contextProvider,
    )

    private fun TestScope.qwenController(
        sockets: RecordingVoiceSocketFactory,
        contextProvider: () -> VoiceSessionContext?,
        onResolvePermission: suspend (String, Boolean) -> Unit = { _, _ -> },
    ): VoiceAssistantController = VoiceAssistantController(
        voiceApi = FakeVaVoiceApi(backendRes = VoiceBackendResponse(backend = "qwen-realtime", backends = listOf("qwen-realtime"))),
        voicePrefs = InMemoryVoicePrefs(VoiceSettings(qwenVoiceId = "Cherry")),
        dictationPrefs = FakeVaDictationPrefs(),
        baseUrlProvider = { "https://hub.example.test" },
        credentialProvider = { "credential-123" },
        socketFactory = sockets,
        captureFactory = { FakeVaCapture() },
        playbackFactory = { FakeVaPlayback() },
        onSendAgentMessage = { true },
        onResolvePermission = onResolvePermission,
        scope = backgroundScope,
        contextProvider = contextProvider,
    )

    /** The `result` of the last tool response a Gemini transport was handed. */
    private fun toolResponse(sent: List<String>): String? = sent.lastOrNull()?.let { frame ->
        val obj = runCatching { HapiJson.parseToJsonElement(frame).jsonObject }.getOrNull() ?: return@let null
        val responses = (obj["toolResponse"] as? JsonObject)?.get("functionResponses") as? JsonArray ?: return@let null
        responses[0].jsonObject["response"]!!.jsonObject["result"]!!.jsonPrimitive.content
    }

    private fun audioFrames(sent: List<String>): List<String> = sent.filter { it.contains("audio/pcm;rate=16000") }

    private fun parseQuery(query: String): Map<String, String> =
        query.split('&').filter { it.isNotEmpty() }.associate { pair ->
            val index = pair.indexOf('=')
            URLDecoder.decode(pair.substring(0, index), StandardCharsets.UTF_8.name()) to
                URLDecoder.decode(pair.substring(index + 1), StandardCharsets.UTF_8.name())
        }

    /** The `session.instructions` of every session.update frame the socket was handed, in order. */
    private fun sessionUpdateInstructions(sent: List<String>): List<String> = sent.mapNotNull { frame ->
        val obj = runCatching { HapiJson.parseToJsonElement(frame).jsonObject }.getOrNull() ?: return@mapNotNull null
        if (obj["type"]?.jsonPrimitive?.contentOrNull != "session.update") return@mapNotNull null
        obj["session"]!!.jsonObject["instructions"]!!.jsonPrimitive.content
    }

    @Test
    fun `status bar renders active controls and handles mute and end`() {
        var mutedToggled = false
        var ended = false
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                VoiceStatusBar(
                    state = VoiceAssistantState.Connected(backend = "qwen-realtime", muted = false),
                    onToggleMute = { mutedToggled = true },
                    onStop = { ended = true },
                    onDismissError = {},
                )
            }
        }
        composeRule.onNodeWithTag("voice-status-bar").assertIsDisplayed()
        composeRule.onNodeWithText("Mute").performClick()
        assertTrue(mutedToggled)
        composeRule.onNodeWithText("End").performClick()
        assertTrue(ended)
    }
}
