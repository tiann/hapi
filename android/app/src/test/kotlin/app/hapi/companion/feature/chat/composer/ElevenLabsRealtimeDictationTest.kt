@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.chat.composer

import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.Request

private const val SESSION_STARTED = """{"message_type":"session_started","session_id":"scribe-test","config":{}}"""

private class ScribeTestSocket(private val listener: ProviderSocketListener) : ProviderSocket {
    override var isOpen: Boolean = false
        private set
    val textFrames = mutableListOf<String>()
    val binaryFrames = mutableListOf<ByteArray>()
    var closes = 0

    override fun send(text: String) { textFrames += text }
    override fun send(bytes: ByteArray) { binaryFrames += bytes }
    override fun close() { closes++; isOpen = false }

    fun upgrade() { isOpen = true; listener.onOpen() }
    fun receive(text: String) = listener.onMessage(text)
    fun disconnect() { isOpen = false; listener.onClosed() }
    fun fail(error: Throwable) { isOpen = false; listener.onFailure(error) }
}

private class ScribeTestSockets : ProviderSocketFactory {
    data class Request(val url: String, val authValue: String?, val socket: ScribeTestSocket)

    val requests = mutableListOf<Request>()
    val lastSocket get() = requests.last().socket

    override fun open(url: String, listener: ProviderSocketListener): ProviderSocket = record(url, null, listener)

    override fun open(url: String, authValue: String, listener: ProviderSocketListener): ProviderSocket =
        record(url, authValue, listener)

    private fun record(url: String, authValue: String?, listener: ProviderSocketListener): ProviderSocket =
        ScribeTestSocket(listener).also { requests += Request(url, authValue, it) }
}

private class ScribeTestAudio : StreamingAudioSource {
    var starts = 0
    var stops = 0
    var releases = 0
    var onStopChunk: ByteArray? = null
    var startError: Exception? = null
    private var consumer: ((ByteArray) -> Unit)? = null

    override fun startCapture(onChunk: (ByteArray) -> Unit) {
        starts++
        startError?.let { throw it }
        consumer = onChunk
    }

    override fun stopCapture() {
        stops++
        onStopChunk?.let(::push)
        consumer = null
    }

    override fun release() { releases++; consumer = null }
    fun push(bytes: ByteArray) { checkNotNull(consumer)(bytes) }
}

private class ScribeTestCallbacks : RealtimeTranscriptionCallbacks {
    var connected = 0
    val previews = mutableListOf<String>()
    val finals = mutableListOf<String>()
    val failures = mutableListOf<Throwable>()
    override fun onConnected() { connected++ }
    override fun onPartial(text: String) { previews += text }
    override fun onFinal(text: String) { finals += text }
    override fun onError(error: Throwable) { failures += error }
}

private class ScribeTestRig {
    val transport = ScribeTestSockets()
    val audio = ScribeTestAudio()
    val callbacks = ScribeTestCallbacks()
    val socket get() = transport.lastSocket
    private val adapter = ElevenLabsRealtimeDictation(transport, audio)

    fun start(scope: TestScope) = scope.backgroundScope.async {
        runCatching { adapter.start("scribe-token", "zh-CN", callbacks) }
    }

    suspend fun connect(scope: TestScope): RealtimeTranscriptionSession {
        val opening = start(scope)
        scope.runCurrent()
        socket.upgrade()
        socket.receive(SESSION_STARTED)
        return opening.await().getOrThrow()
    }
}

private fun audioFrame(base64: String, commit: Boolean = false) = Json.parseToJsonElement(
    """{"message_type":"input_audio_chunk","audio_base_64":"$base64","commit":$commit,"sample_rate":16000}""",
)

class ElevenLabsRealtimeDictationTest {
    @Test
    fun `listen URL encodes single use token and normalizes locale for Scribe`() {
        val token = "single-use+/=?&token"
        val listen = ElevenLabsRealtimeDictation.buildListenUrl(token, "ZH-CN")
        assertTrue(listen.startsWith("wss://"))
        val url = Request.Builder().url(listen).build().url
        assertEquals("api.elevenlabs.io", url.host)
        assertEquals("/v1/speech-to-text/realtime", url.encodedPath)
        assertEquals(token, url.queryParameter("token"))
        assertEquals("scribe_v2_realtime", url.queryParameter("model_id"))
        assertEquals("manual", url.queryParameter("commit_strategy"))
        assertEquals("pcm_16000", url.queryParameter("audio_format"))
        assertEquals("1", url.queryParameter("num_channels"))
        assertEquals("zh", url.queryParameter("language_code"))
        val auto = Request.Builder().url(ElevenLabsRealtimeDictation.buildListenUrl(token, null)).build().url
        assertNull(auto.queryParameter("language_code"))
    }

    @Test
    fun `starts mic on session ready and sends PCM Base64 as text only`() = runTest {
        val rig = ScribeTestRig()
        val opening = rig.start(this)
        runCurrent()
        assertNull(rig.transport.requests.single().authValue)
        rig.socket.upgrade()
        runCurrent()
        assertFalse(opening.isCompleted)
        assertEquals(0, rig.audio.starts)
        assertEquals(0, rig.callbacks.connected)

        rig.socket.receive(SESSION_STARTED)
        val session = opening.await().getOrThrow()
        assertEquals(1, rig.audio.starts)
        assertEquals(1, rig.callbacks.connected)
        rig.socket.receive(SESSION_STARTED)
        rig.audio.push(byteArrayOf())
        rig.audio.push(byteArrayOf(-1, 2, 3, 4))
        assertEquals(1, rig.audio.starts)
        assertEquals(audioFrame("/wIDBA=="), Json.parseToJsonElement(rig.socket.textFrames.single()))
        assertTrue(rig.socket.binaryFrames.isEmpty())
        session.cancel()
    }

    @Test
    fun `manual commit follows final audio chunk and uses exactly one committed transcript`() = runTest {
        val rig = ScribeTestRig()
        val session = rig.connect(this)
        rig.socket.receive("not JSON")
        rig.socket.receive("""{"message_type":"warning","warning":"test"}""")
        rig.socket.receive("""{"message_type":"partial_transcript","text":"hel"}""")
        rig.socket.receive("""{"message_type":"partial_transcript","text":"hello"}""")
        assertEquals(listOf("hel", "hello"), rig.callbacks.previews)
        rig.audio.push(byteArrayOf(1, 2))
        rig.audio.onStopChunk = byteArrayOf(3, 4)

        val stopping = backgroundScope.async { session.stop() }
        runCurrent()
        session.stop() // duplicate stop is a no-op
        assertFalse(stopping.isCompleted)
        assertEquals(1, rig.audio.stops)
        assertEquals(
            listOf(audioFrame("AQI="), audioFrame("AwQ="), audioFrame("", commit = true)),
            rig.socket.textFrames.map { Json.parseToJsonElement(it) },
        )

        rig.socket.receive("""{"message_type":"committed_transcript","text":"hello world"}""")
        stopping.await()
        rig.socket.receive("""{"message_type":"committed_transcript","text":"duplicate"}""")
        rig.socket.disconnect()
        assertEquals(listOf("hello world"), rig.callbacks.finals)
        assertTrue(rig.callbacks.failures.isEmpty())
        assertEquals(1, rig.audio.releases)
        assertEquals(1, rig.socket.closes)
    }

    @Test
    fun `manual stop falls back to the latest partial after 2500ms`() = runTest {
        val rig = ScribeTestRig()
        val session = rig.connect(this)
        rig.socket.receive("""{"message_type":"partial_transcript","text":"latest preview"}""")
        val stopping = backgroundScope.async { session.stop() }
        runCurrent()
        advanceTimeBy(2_499)
        runCurrent()
        assertFalse(stopping.isCompleted)
        assertTrue(rig.callbacks.finals.isEmpty())
        advanceTimeBy(1)
        runCurrent()
        stopping.await()
        assertEquals(listOf("latest preview"), rig.callbacks.finals)
        assertEquals(1, rig.audio.releases)
        assertEquals(1, rig.socket.closes)
    }

    @Test
    fun `upgraded socket without session ready times out at 10 seconds`() = runTest {
        val rig = ScribeTestRig()
        val opening = rig.start(this)
        runCurrent()
        rig.socket.upgrade()
        advanceTimeBy(9_999)
        runCurrent()
        assertFalse(opening.isCompleted)
        advanceTimeBy(1)
        runCurrent()
        assertEquals("ElevenLabs realtime connection timed out", opening.await().exceptionOrNull()?.message)
        rig.socket.receive(SESSION_STARTED)
        assertEquals(0, rig.audio.starts)
        assertEquals(0, rig.callbacks.connected)
        assertTrue(rig.callbacks.failures.isEmpty())
        assertEquals(1, rig.audio.releases)
        assertEquals(1, rig.socket.closes)
    }

    @Test
    fun `auth and mic failure during connection throw and release without terminal callbacks`() = runTest {
        for (micFailure in listOf(false, true)) {
            val rig = ScribeTestRig()
            val opening = rig.start(this)
            runCurrent()
            rig.socket.upgrade()
            if (micFailure) {
                rig.audio.startError = IOException("microphone unavailable")
                rig.socket.receive(SESSION_STARTED)
            } else {
                rig.socket.receive("""{"message_type":"auth_error","error":"token expired"}""")
            }
            val error = assertIs<IOException>(opening.await().exceptionOrNull())
            assertEquals(if (micFailure) "microphone unavailable" else "token expired", error.message)
            assertEquals(0, rig.callbacks.connected)
            assertTrue(rig.callbacks.failures.isEmpty())
            assertEquals(1, rig.audio.releases)
            assertEquals(1, rig.socket.closes)
        }
    }

    @Test
    fun `close immediately after session ready still fails startup without opening the mic`() = runTest {
        val rig = ScribeTestRig()
        val opening = rig.start(this)
        runCurrent()
        rig.socket.upgrade()
        rig.socket.receive(SESSION_STARTED)
        rig.socket.disconnect()
        assertEquals("ElevenLabs realtime transcription disconnected", opening.await().exceptionOrNull()?.message)
        assertEquals(0, rig.callbacks.connected)
        assertEquals(0, rig.audio.starts)
        assertEquals(1, rig.audio.releases)
        assertEquals(1, rig.socket.closes)
    }

    @Test
    fun `provider and transport errors settle once as failures`() = runTest {
        for (transportFailure in listOf(false, true)) {
            val rig = ScribeTestRig()
            val session = rig.connect(this)
            if (transportFailure) rig.socket.fail(IOException("network lost"))
            else rig.socket.receive("""{"message_type":"error","error":"provider failure"}""")
            rig.socket.receive("""{"message_type":"committed_transcript","text":"late"}""")
            session.stop()
            assertEquals(if (transportFailure) "network lost" else "provider failure", rig.callbacks.failures.single().message)
            assertTrue(rig.callbacks.finals.isEmpty())
            assertEquals(1, rig.audio.releases)
            assertEquals(1, rig.socket.closes)
        }
    }

    @Test
    fun `cancel drops late results without committing`() = runTest {
        val rig = ScribeTestRig()
        val session = rig.connect(this)
        session.cancel()
        rig.socket.receive("""{"message_type":"partial_transcript","text":"late"}""")
        rig.socket.receive("""{"message_type":"committed_transcript","text":"late"}""")
        rig.socket.disconnect()
        session.stop()
        assertTrue(rig.socket.textFrames.isEmpty())
        assertTrue(rig.callbacks.previews.isEmpty())
        assertTrue(rig.callbacks.finals.isEmpty())
        assertTrue(rig.callbacks.failures.isEmpty())
        assertEquals(1, rig.audio.releases)
        assertEquals(1, rig.socket.closes)
    }

    @Test
    fun `clean socket close during manual commit uses partial fallback`() = runTest {
        val rig = ScribeTestRig()
        val session = rig.connect(this)
        rig.socket.receive("""{"message_type":"partial_transcript","text":"before disconnect"}""")
        val stopping = backgroundScope.async { session.stop() }
        runCurrent()
        rig.socket.disconnect()
        stopping.await()
        assertEquals(listOf("before disconnect"), rig.callbacks.finals)
        assertTrue(rig.callbacks.failures.isEmpty())
        assertEquals(1, rig.audio.releases)
    }
}

class RealtimeProviderDispatchTest {
    @Test
    fun `controller streams ElevenLabs and Deepgram while OpenAI realtime stays off`() = runTest {
        val tokens = mutableListOf<Pair<String, String?>>()
        val sockets = ScribeTestSockets()
        val audio = mutableListOf<ScribeTestAudio>()
        val engine = ProductionRealtimeDictationEngine(
            fetchCredential = { provider, language -> tokens += provider to language; "$provider-test-value" },
            socketFactory = sockets,
            audioFactory = { ScribeTestAudio().also { audio += it } },
        )
        val uploads = mutableListOf<String>()
        var standardStarts = 0
        var preferred = "elevenlabs"
        val controller = DictationController(
            api = object : DictationApi {
                override suspend fun transcriptionProviders() = TranscriptionProvidersResponse(
                    providers = listOf("openai", "elevenlabs", "deepgram").map {
                        TranscriptionProviderInfo(it, it, listOf("standard", "realtime"))
                    },
                )
                override suspend fun transcribe(
                    audio: ByteArray,
                    filename: String,
                    mimeType: String,
                    provider: String,
                    language: String?,
                ): TranscriptionResponse {
                    uploads += provider
                    return TranscriptionResponse(text = "uploaded")
                }
            },
            recorder = object : DictationRecorder {
                override val filename = "speech.m4a"
                override val mimeType = "audio/mp4"
                override fun start() { standardStarts++ }
                override fun stop() = byteArrayOf(1)
                override fun cancel() = Unit
            },
            scope = backgroundScope,
            preferredProviderId = { preferred },
            preferredMode = { "realtime" },
            languageCode = { "ja-JP" },
            realtimeEngine = engine,
        )
        val events = mutableListOf<DictationEvent>()
        backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) { controller.events.collect { events += it } }

        controller.refreshAvailability()
        assertTrue(controller.isAvailable.value)
        assertTrue(tokens.isEmpty())
        controller.toggle()
        runCurrent()
        sockets.lastSocket.upgrade()
        runCurrent()
        assertIs<DictationState.Starting>(controller.state.value)
        sockets.lastSocket.receive(SESSION_STARTED)
        runCurrent()
        assertIs<DictationState.Recording>(controller.state.value)
        val scribe = sockets.requests.single()
        val url = Request.Builder().url(scribe.url).build().url
        assertNull(scribe.authValue)
        assertEquals("elevenlabs-test-value", url.queryParameter("token"))
        assertEquals("ja", url.queryParameter("language_code"))
        scribe.socket.receive("""{"message_type":"partial_transcript","text":"preview"}""")
        assertEquals("preview", assertIs<DictationState.Recording>(controller.state.value).partial)
        controller.toggle()
        runCurrent()
        assertIs<DictationState.Transcribing>(controller.state.value)
        scribe.socket.receive("""{"message_type":"committed_transcript","text":"Scribe result"}""")
        runCurrent()
        assertIs<DictationState.Idle>(controller.state.value)
        assertEquals(listOf<DictationEvent>(DictationEvent.Transcribed("Scribe result")), events)

        preferred = "deepgram"
        controller.toggle()
        runCurrent()
        sockets.lastSocket.upgrade()
        runCurrent()
        assertIs<DictationState.Recording>(controller.state.value)
        val deepgram = sockets.requests.last()
        assertEquals("deepgram-test-value", deepgram.authValue)
        audio.last().push(byteArrayOf(1, 2))
        assertContentEquals(byteArrayOf(1, 2), deepgram.socket.binaryFrames.single())
        controller.cancel()
        assertIs<DictationState.Idle>(controller.state.value)
        assertEquals(0, standardStarts)
        assertTrue(uploads.isEmpty())

        preferred = "openai"
        controller.toggle()
        runCurrent()
        assertIs<DictationState.Recording>(controller.state.value)
        controller.toggle()
        runCurrent()
        assertEquals(listOf("openai"), uploads)
        assertEquals(1, standardStarts)
        assertEquals(listOf<Pair<String, String?>>("elevenlabs" to "ja-JP", "deepgram" to "ja-JP"), tokens)
        assertEquals(2, sockets.requests.size)
        assertEquals(listOf(1, 1), audio.map { it.releases })
        assertFailsWith<IllegalArgumentException> { engine.start("openai", null, ScribeTestCallbacks()) }
        assertEquals(2, tokens.size)
    }

    @Test
    fun `controller publishes Recording only after its engine hands over the live session`() = runTest {
        val returnSession = CompletableDeferred<Unit>()
        var stops = 0
        val controller = DictationController(
            api = object : DictationApi {
                override suspend fun transcriptionProviders() = TranscriptionProvidersResponse(
                    providers = listOf(TranscriptionProviderInfo("elevenlabs", "ElevenLabs", listOf("realtime"))),
                )
                override suspend fun transcribe(
                    audio: ByteArray, filename: String, mimeType: String, provider: String, language: String?,
                ): TranscriptionResponse = error("unexpected upload")
            },
            recorder = object : DictationRecorder {
                override val filename = "unused"
                override val mimeType = "unused"
                override fun start() = error("unexpected standard recording")
                override fun stop(): ByteArray = error("unexpected standard stop")
                override fun cancel() = Unit
            },
            scope = backgroundScope,
            realtimeEngine = object : RealtimeDictationEngine {
                override val supportedProviders = setOf("elevenlabs")
                override suspend fun start(
                    provider: String, language: String?, callbacks: RealtimeTranscriptionCallbacks,
                ): RealtimeTranscriptionSession {
                    callbacks.onConnected()
                    callbacks.onPartial("ready preview")
                    returnSession.await()
                    return object : RealtimeTranscriptionSession {
                        override suspend fun stop() { stops++; callbacks.onFinal("done") }
                        override fun cancel() = Unit
                    }
                }
            },
        )
        controller.toggle()
        runCurrent()
        assertIs<DictationState.Starting>(controller.state.value)
        controller.toggle()
        returnSession.complete(Unit)
        runCurrent()
        assertEquals("ready preview", assertIs<DictationState.Recording>(controller.state.value).partial)
        controller.toggle()
        runCurrent()
        assertEquals(1, stops)
        assertIs<DictationState.Idle>(controller.state.value)
    }
}
