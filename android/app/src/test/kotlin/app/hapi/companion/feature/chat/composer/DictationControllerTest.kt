package app.hapi.companion.feature.chat.composer

import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.yield
import kotlinx.coroutines.test.runTest

// ------------------------------------------------------------------ fakes --

private class FakeDictationApi : DictationApi {
    var providersResult: TranscriptionProvidersResponse = TranscriptionProvidersResponse(
        providers = listOf(
            TranscriptionProviderInfo(id = "openai", label = "OpenAI", modes = listOf("standard", "realtime")),
            TranscriptionProviderInfo(id = "groq", label = "Groq", modes = listOf("standard")),
        ),
    )
    var providersFailure: Exception? = null
    var providersCalls = 0

    var transcribeResult: TranscriptionResponse = TranscriptionResponse(text = "hello world")
    var transcribeFailure: Exception? = null
    /** While set, `transcribe` waits on it — a take parked in Transcribing. */
    var transcribeGate: CompletableDeferred<Unit>? = null
    val transcribeCalls = mutableListOf<TranscribeCall>()

    class TranscribeCall(
        val audio: ByteArray,
        val filename: String,
        val mimeType: String,
        val provider: String,
        val language: String?,
    )

    override suspend fun transcriptionProviders(): TranscriptionProvidersResponse {
        providersCalls += 1
        providersFailure?.let { throw it }
        return providersResult
    }

    override suspend fun transcribe(
        audio: ByteArray,
        filename: String,
        mimeType: String,
        provider: String,
        language: String?,
    ): TranscriptionResponse {
        transcribeCalls += TranscribeCall(audio, filename, mimeType, provider, language)
        transcribeGate?.await()
        transcribeFailure?.let { throw it }
        return transcribeResult
    }
}

private class FakeRecorder : DictationRecorder {
    override val filename = "speech.m4a"
    override val mimeType = "audio/mp4"

    var startFailure: Exception? = null
    var stopFailure: Exception? = null
    var stopResult: ByteArray? = byteArrayOf(1, 2, 3)
    var startCalls = 0
    var stopCalls = 0
    var cancelCalls = 0

    override fun start() {
        startCalls += 1
        startFailure?.let { throw it }
    }

    override fun stop(): ByteArray? {
        stopCalls += 1
        stopFailure?.let { throw it }
        return stopResult
    }

    override fun cancel() {
        cancelCalls += 1
    }
}

private class FakeRealtimeEngine(override val supportedProviders: Set<String> = setOf("deepgram")) : RealtimeDictationEngine {
    val starts = mutableListOf<String>()
    val sessions = mutableListOf<FakeRealtimeSession>()
    var startFailure: Exception? = null

    override suspend fun start(
        provider: String,
        language: String?,
        callbacks: RealtimeTranscriptionCallbacks,
    ): RealtimeTranscriptionSession {
        starts += provider
        startFailure?.let { throw it }
        val session = FakeRealtimeSession(callbacks)
        sessions += session
        callbacks.onConnected() // the real engine fires this from within start
        return session
    }
}

private class FakeRealtimeSession(private val callbacks: RealtimeTranscriptionCallbacks) : RealtimeTranscriptionSession {
    var stopCalls = 0
    var cancelCalls = 0
    var pendingFinal: String? = null
    var stopFailure: Exception? = null

    override suspend fun stop() {
        stopCalls += 1
        stopFailure?.let { throw it }
        pendingFinal?.let { callbacks.onFinal(it) }
    }

    override fun cancel() {
        cancelCalls += 1
    }

    fun partial(text: String) = callbacks.onPartial(text)

    fun fail(error: Throwable) = callbacks.onError(error)
}

private class Harness(
    testScope: kotlinx.coroutines.test.TestScope,
    engine: RealtimeDictationEngine? = null,
) {
    val api = FakeDictationApi()
    val recorder = FakeRecorder()
    val events = mutableListOf<DictationEvent>()

    /** Settings-backed provider choice + language override (live getters). */
    var preferredProvider: String? = null
    var language: String? = null

    /** Settings-backed transcription mode (`hapi-transcription-mode` twin). */
    var preferredMode: String? = null

    val controller = DictationController(
        api = api,
        recorder = recorder,
        scope = testScope.backgroundScope,
        now = { 42_000L },
        preferredProviderId = { preferredProvider },
        languageCode = { language },
        preferredMode = { preferredMode },
        realtimeEngine = engine,
    )

    init {
        testScope.backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) {
            controller.events.collect { events += it }
        }
    }

    /** Records one take and returns its transcribe call. */
    suspend fun recordAndStop(): FakeDictationApi.TranscribeCall {
        controller.toggle()
        controller.state.first { it is DictationState.Recording }
        controller.toggle()
        controller.state.first { it is DictationState.Idle }
        return api.transcribeCalls.last()
    }

    /** Records one take ended by a stop-and-send carrying [initialText], and waits it out. */
    suspend fun recordAndSend(initialText: String) {
        controller.toggle()
        controller.state.first { it is DictationState.Recording }
        controller.stopAndSend(initialText)
        controller.state.first { it is DictationState.Idle }
        yield() // the events collector receives the emission
    }
}

// ------------------------------------------------------------------ tests --

class DictationControllerTest {

    @Test
    fun `preflight enables dictation without recording and reuses provider`() = runTest {
        val harness = Harness(this)
        assertEquals(false, harness.controller.isAvailable.value)

        harness.controller.refreshAvailability()
        assertTrue(harness.controller.isAvailable.value)
        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(0, harness.recorder.startCalls)
        yield()
        assertTrue(harness.events.isEmpty())

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.refreshAvailability()
        assertTrue(harness.controller.isAvailable.value)
        assertEquals(2, harness.api.providersCalls)
        harness.controller.cancel()
    }

    @Test
    fun `preflight hides empty and realtime-only providers silently`() = runTest {
        val harness = Harness(this)
        for (providers in listOf(emptyList(), listOf(
            TranscriptionProviderInfo(id = "browser-local", label = "Browser", modes = listOf("realtime")),
        ))) {
            harness.api.providersResult = TranscriptionProvidersResponse(providers = providers)
            harness.controller.refreshAvailability()
            assertEquals(false, harness.controller.isAvailable.value)
        }
        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(0, harness.recorder.startCalls)
        yield()
        assertTrue(harness.events.isEmpty())
    }

    @Test
    fun `preflight failure hides button silently and can retry`() = runTest {
        val harness = Harness(this)
        harness.controller.refreshAvailability()
        assertTrue(harness.controller.isAvailable.value)

        harness.api.providersFailure = RuntimeException("hub unreachable")
        harness.controller.refreshAvailability()
        assertEquals(false, harness.controller.isAvailable.value)
        assertEquals(0, harness.recorder.startCalls)
        yield()
        assertTrue(harness.events.isEmpty())

        harness.api.providersFailure = null
        harness.controller.refreshAvailability()
        assertTrue(harness.controller.isAvailable.value)
    }

    @Test
    fun `preflight reflects provider configuration changes`() = runTest {
        val harness = Harness(this)
        harness.controller.refreshAvailability()
        assertTrue(harness.controller.isAvailable.value)

        harness.api.providersResult = TranscriptionProvidersResponse(providers = emptyList())
        harness.controller.refreshAvailability()
        assertEquals(false, harness.controller.isAvailable.value)

        harness.api.providersResult = TranscriptionProvidersResponse(providers = listOf(
            TranscriptionProviderInfo(id = "groq", label = "Groq", modes = listOf("standard")),
        ))
        harness.controller.refreshAvailability()
        assertTrue(harness.controller.isAvailable.value)
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }
        assertEquals("groq", harness.api.transcribeCalls.single().provider)
    }

    @Test
    fun `record then stop uploads the take and emits the transcript`() = runTest {
        val harness = Harness(this)

        harness.controller.toggle()
        val recording = harness.controller.state.first { it is DictationState.Recording }
        assertEquals(42_000L, (recording as DictationState.Recording).startedAtMs)
        assertEquals(1, harness.recorder.startCalls)

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        val call = harness.api.transcribeCalls.single()
        assertTrue(call.audio.contentEquals(byteArrayOf(1, 2, 3)))
        assertEquals("speech.m4a", call.filename)
        assertEquals("audio/mp4", call.mimeType)
        // First provider supporting standard mode wins.
        assertEquals("openai", call.provider)
        assertNull(call.language)
        assertEquals(listOf<DictationEvent>(DictationEvent.Transcribed("hello world")), harness.events)
    }

    @Test
    fun `provider discovery is memoized across takes`() = runTest {
        val harness = Harness(this)

        repeat(2) {
            harness.controller.toggle()
            harness.controller.state.first { it is DictationState.Recording }
            harness.controller.toggle()
            harness.controller.state.first { it is DictationState.Idle }
        }

        assertEquals(1, harness.api.providersCalls)
        assertEquals(2, harness.api.transcribeCalls.size)
    }

    @Test
    fun `no standard-capable provider emits NoProvider and never records`() = runTest {
        val harness = Harness(this)
        harness.api.providersResult = TranscriptionProvidersResponse(
            // Realtime-only (browser-local shape) must not qualify.
            providers = listOf(
                TranscriptionProviderInfo(id = "browser-local", label = "Browser", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(listOf<DictationEvent>(DictationEvent.NoProvider), harness.events)
        assertEquals(0, harness.recorder.startCalls)
    }

    @Test
    fun `provider discovery failure surfaces as an error`() = runTest {
        val harness = Harness(this)
        harness.api.providersFailure = RuntimeException("hub unreachable")

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(
            listOf<DictationEvent>(
                DictationEvent.Error(DictationErrorKind.HubUnreachable, "hub unreachable"),
            ),
            harness.events,
        )
        assertEquals(0, harness.recorder.startCalls)
    }

    @Test
    fun `recorder start failure surfaces as an error`() = runTest {
        val harness = Harness(this)
        harness.recorder.startFailure = RuntimeException("mic busy")

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.StartFailed, "mic busy")),
            harness.events,
        )
        assertTrue(harness.api.transcribeCalls.isEmpty())
    }

    @Test
    fun `empty take reports no audio without uploading`() = runTest {
        val harness = Harness(this)
        harness.recorder.stopResult = null

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.NoAudio)),
            harness.events,
        )
        assertTrue(harness.api.transcribeCalls.isEmpty())
    }

    @Test
    fun `transcription failure emits the error and returns to idle`() = runTest {
        val harness = Harness(this)
        harness.api.transcribeFailure = RuntimeException("upload exploded")

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(
            listOf<DictationEvent>(
                DictationEvent.Error(DictationErrorKind.TranscriptionFailed, "upload exploded"),
            ),
            harness.events,
        )
    }

    @Test
    fun `cancel discards the take without uploading`() = runTest {
        val harness = Harness(this)

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.cancel()

        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(1, harness.recorder.cancelCalls)
        assertEquals(0, harness.recorder.stopCalls)
        assertTrue(harness.api.transcribeCalls.isEmpty())
        assertTrue(harness.events.isEmpty())
    }

    @Test
    fun `stored provider preference wins while the hub offers it for standard`() = runTest {
        val harness = Harness(this)
        // Hub order: openai first; the stored choice names groq instead.
        harness.preferredProvider = "groq"

        val call = harness.recordAndStop()

        assertEquals("groq", call.provider)
    }

    @Test
    fun `stale or realtime-only stored preference falls back to the first standard provider`() = runTest {
        val harness = Harness(this)
        // Stored id the hub no longer configures.
        harness.preferredProvider = "elevenlabs"
        assertEquals("openai", harness.recordAndStop().provider)

        // Fresh controller: stored id configured but realtime-only.
        val second = Harness(this)
        second.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "openai", label = "OpenAI", modes = listOf("standard")),
                TranscriptionProviderInfo(id = "browser-local", label = "Browser", modes = listOf("realtime")),
            ),
        )
        second.preferredProvider = "browser-local"
        assertEquals("openai", second.recordAndStop().provider)
    }

    @Test
    fun `changing the stored preference re-resolves the memoized provider`() = runTest {
        val harness = Harness(this)

        assertEquals("openai", harness.recordAndStop().provider)
        harness.preferredProvider = "groq"
        assertEquals("groq", harness.recordAndStop().provider)

        // One discovery per distinct preference value, not per take.
        assertEquals(2, harness.api.providersCalls)
        // An unchanged preference keeps the memoization across further takes.
        assertEquals("groq", harness.recordAndStop().provider)
        assertEquals(2, harness.api.providersCalls)
    }

    @Test
    fun `language override rides the transcription request`() = runTest {
        val harness = Harness(this)
        harness.language = "zh-CN"

        assertEquals("zh-CN", harness.recordAndStop().language)
    }
}

/**
 * Web `stopAndSend` (`useDictation.ts` → `sendOnFinishRef`): the take ends
 * with the composer's text owed to its transcript, and the message — not a
 * transcript for the composer — comes back; a failed take hands the text back.
 */
class DictationStopAndSendTest {

    @Test
    fun `stopAndSend joins the draft and the transcript as one message`() = runTest {
        val harness = Harness(this)

        harness.recordAndSend(initialText = "Fix the flaky test")

        assertEquals(1, harness.recorder.stopCalls)
        assertEquals(listOf<DictationEvent>(DictationEvent.SendTranscript("Fix the flaky test hello world")), harness.events)
        assertIs<DictationState.Idle>(harness.controller.state.value)
    }

    @Test
    fun `an empty draft sends the transcript alone`() = runTest {
        val harness = Harness(this)

        harness.recordAndSend(initialText = "")

        assertEquals(listOf<DictationEvent>(DictationEvent.SendTranscript("hello world")), harness.events)
    }

    @Test
    fun `a blank message under stopAndSend sends nothing`() = runTest {
        val harness = Harness(this)
        harness.api.transcribeResult = TranscriptionResponse(text = "   ")

        harness.recordAndSend(initialText = "")

        assertTrue(harness.events.isEmpty())
        assertIs<DictationState.Idle>(harness.controller.state.value)
    }

    @Test
    fun `a take that follows a stopAndSend appends to the composer again`() = runTest {
        val harness = Harness(this)

        harness.recordAndSend(initialText = "draft")
        harness.recordAndStop()

        assertEquals(
            listOf<DictationEvent>(
                DictationEvent.SendTranscript("draft hello world"),
                DictationEvent.Transcribed("hello world"),
            ),
            harness.events,
        )
    }

    @Test
    fun `recorder failure under stopAndSend hands the draft back`() = runTest {
        val harness = Harness(this)
        harness.recorder.stopFailure = RuntimeException("stop broke")

        harness.recordAndSend(initialText = "draft")

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.RecordingFailed, "stop broke", unsentText = "draft")),
            harness.events,
        )
        assertTrue(harness.api.transcribeCalls.isEmpty())
    }

    @Test
    fun `an empty take under stopAndSend hands the draft back`() = runTest {
        val harness = Harness(this)
        harness.recorder.stopResult = null

        harness.recordAndSend(initialText = "draft")

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.NoAudio, unsentText = "draft")),
            harness.events,
        )
    }

    @Test
    fun `transcription failure under stopAndSend hands the draft back`() = runTest {
        val harness = Harness(this)
        harness.api.transcribeFailure = RuntimeException("upload exploded")

        harness.recordAndSend(initialText = "draft")

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.TranscriptionFailed, "upload exploded", unsentText = "draft")),
            harness.events,
        )
    }

    @Test
    fun `stopAndSend is ignored while idle`() = runTest {
        val harness = Harness(this)

        harness.controller.stopAndSend("draft")

        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(0, harness.recorder.startCalls)
        assertEquals(0, harness.recorder.stopCalls)
        assertTrue(harness.events.isEmpty())
    }

    @Test
    fun `stopAndSend waits while a take is already transcribing`() = runTest {
        val harness = Harness(this)
        harness.api.transcribeGate = CompletableDeferred()

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Transcribing }

        // Web `stop`: `if (transcribingRef.current) return` — the take in flight owes no send.
        harness.controller.stopAndSend("late")
        assertIs<DictationState.Transcribing>(harness.controller.state.value)

        harness.api.transcribeGate!!.complete(Unit)
        harness.controller.state.first { it is DictationState.Idle }
        yield()

        assertEquals(listOf<DictationEvent>(DictationEvent.Transcribed("hello world")), harness.events)
    }

    @Test
    fun `a realtime stopAndSend joins the draft with the final transcript`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        engine.sessions.single().pendingFinal = "hello there"
        harness.controller.stopAndSend(initialText = "draft")
        harness.controller.state.first { it is DictationState.Idle }
        yield()

        assertEquals(1, engine.sessions.single().stopCalls)
        assertTrue(harness.api.transcribeCalls.isEmpty())
        assertEquals(listOf<DictationEvent>(DictationEvent.SendTranscript("draft hello there")), harness.events)
    }

    @Test
    fun `a realtime stopAndSend failure hands the draft back`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        engine.sessions.single().stopFailure = RuntimeException("flush broke")
        harness.controller.stopAndSend(initialText = "draft")
        harness.controller.state.first { it is DictationState.Idle }
        yield()

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.TranscriptionFailed, "flush broke", unsentText = "draft")),
            harness.events,
        )
    }

    @Test
    fun `cancel during a realtime stopAndSend drops the send with the take`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.stopAndSend(initialText = "draft")
        assertIs<DictationState.Transcribing>(harness.controller.state.value)
        harness.controller.cancel()

        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(1, engine.sessions.single().cancelCalls)
        yield()
        assertTrue(harness.events.isEmpty())
    }

    // ------------------------------------------------- the screen's side --

    @Test
    fun `a failed stop-and-send puts its text back only into a composer that stayed empty`() {
        assertEquals("draft words", restoreUnsentDictationText(currentText = "", unsentText = "draft words"))
        assertEquals("draft words", restoreUnsentDictationText(currentText = "  \n", unsentText = "draft words"))
        // What the user typed since is theirs (web `if (!config.getCurrentText().trim())`).
        assertNull(restoreUnsentDictationText(currentText = "typed since", unsentText = "draft words"))
        // Nothing to put back.
        assertNull(restoreUnsentDictationText(currentText = "", unsentText = ""))
        assertNull(restoreUnsentDictationText(currentText = "", unsentText = "   "))
        assertNull(restoreUnsentDictationText(currentText = "", unsentText = null))
    }

    @Test
    fun `an ordinary take carries no unsent text`() = runTest {
        val harness = Harness(this)
        harness.api.transcribeFailure = RuntimeException("upload exploded")

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        val error = harness.events.single() as DictationEvent.Error
        assertNull(error.unsentText)
        assertEquals(DictationErrorKind.TranscriptionFailed, error.kind)
    }
}

class ResolveStandardProviderTest {

    private val catalog = listOf(
        TranscriptionProviderInfo(id = "openai", label = "OpenAI", modes = listOf("standard", "realtime")),
        TranscriptionProviderInfo(id = "elevenlabs", label = "ElevenLabs", modes = listOf("standard", "realtime")),
        TranscriptionProviderInfo(id = "groq", label = "Groq", modes = listOf("standard")),
        TranscriptionProviderInfo(id = "browser-local", label = "Browser", modes = listOf("realtime")),
    )

    @Test
    fun `null preference takes the first standard-capable provider`() {
        assertEquals("openai", resolveStandardProvider(null, catalog)!!.id)
    }

    @Test
    fun `standard-capable preference is honored regardless of hub order`() {
        assertEquals("groq", resolveStandardProvider("groq", catalog)!!.id)
    }

    @Test
    fun `realtime-only or unknown preference falls back to hub order`() {
        assertEquals("openai", resolveStandardProvider("browser-local", catalog)!!.id)
        assertEquals("openai", resolveStandardProvider("no-such-provider", catalog)!!.id)
    }

    @Test
    fun `no standard-capable provider yields null even with a preference`() {
        val realtimeOnly = catalog.filter { !it.modes.contains("standard") }
        assertNull(resolveStandardProvider("openai", realtimeOnly))
        assertNull(resolveStandardProvider(null, emptyList()))
    }

    // ------------------------------------------------ realtime (slice C-③) --

    @Test
    fun `stored realtime mode and provider stream partials into the final transcript`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "groq", label = "Groq", modes = listOf("standard")),
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime", "standard")),
            ),
        )
        // The stored preference (web `hapi-transcription-mode` + provider id)
        // asks for deepgram in realtime mode.
        harness.preferredProvider = "deepgram"
        harness.preferredMode = "realtime"
        harness.language = "de-DE"

        harness.controller.toggle()
        val recording = harness.controller.state.first { it is DictationState.Recording } as DictationState.Recording
        assertEquals(listOf("deepgram"), engine.starts)
        assertEquals(0, harness.recorder.startCalls)
        assertEquals("", recording.partial)

        engine.sessions.single().partial("hel")
        assertEquals("hel", (harness.controller.state.value as DictationState.Recording).partial)
        engine.sessions.single().partial("hello")

        engine.sessions.single().pendingFinal = "hello there"
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(1, engine.sessions.single().stopCalls)
        assertEquals(0, harness.api.transcribeCalls.size)
        assertEquals(listOf<DictationEvent>(DictationEvent.Transcribed("hello there")), harness.events)
    }

    @Test
    fun `a realtime-first provider streams without a stored mode`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )
        // Web resolveMode default = the provider's own first mode.
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }

        assertEquals(listOf("deepgram"), engine.starts)
        assertEquals(0, harness.recorder.startCalls)
        harness.controller.cancel()
    }

    @Test
    fun `stored standard mode keeps the upload path even with a realtime engine`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime", "standard")),
            ),
        )
        harness.preferredMode = "standard"

        val call = harness.recordAndStop()

        assertTrue(engine.starts.isEmpty())
        assertEquals("deepgram", call.provider)
    }

    @Test
    fun `stored mode invalid for the provider falls back to the provider own order`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime", "standard")),
                TranscriptionProviderInfo(id = "groq", label = "Groq", modes = listOf("standard")),
            ),
        )
        // Stored mode "realtime" names a mode the chosen provider (groq)
        // lacks → the provider's own first mode ("standard") wins, like the
        // web's resolveMode.
        harness.preferredProvider = "groq"
        harness.preferredMode = "realtime"

        val call = harness.recordAndStop()

        assertTrue(engine.starts.isEmpty())
        assertEquals("groq", call.provider)
    }

    @Test
    fun `unsupported realtime provider falls back to standard upload`() = runTest {
        val engine = FakeRealtimeEngine() // supports deepgram only
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "openai", label = "OpenAI", modes = listOf("standard", "realtime")),
                TranscriptionProviderInfo(id = "groq", label = "Groq", modes = listOf("standard")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertTrue(engine.starts.isEmpty())
        // openai carries realtime mode but the engine only supports deepgram,
        // so discovery falls through to the first standard-capable provider.
        assertEquals("openai", harness.api.transcribeCalls.single().provider)
    }

    @Test
    fun `realtime connect failure surfaces as a start error`() = runTest {
        val engine = FakeRealtimeEngine()
        engine.startFailure = RuntimeException("no route to hub")
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.StartFailed, "no route to hub")),
            harness.events,
        )
        assertEquals(0, harness.recorder.startCalls)
    }

    @Test
    fun `realtime engine error mid take emits a transcription error`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        engine.sessions.single().fail(RuntimeException("socket died"))
        yield() // let the events collector receive the synchronous emission

        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.TranscriptionFailed, "socket died")),
            harness.events,
        )
    }

    @Test
    fun `realtime stop failure emits a transcription error and returns to idle`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        engine.sessions.single().stopFailure = RuntimeException("flush broke")
        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Idle }

        assertEquals(
            listOf<DictationEvent>(DictationEvent.Error(DictationErrorKind.TranscriptionFailed, "flush broke")),
            harness.events,
        )
    }

    @Test
    fun `cancel on a realtime take abandons the session without a transcript`() = runTest {
        val engine = FakeRealtimeEngine()
        val harness = Harness(this, engine)
        harness.api.providersResult = TranscriptionProvidersResponse(
            providers = listOf(
                TranscriptionProviderInfo(id = "deepgram", label = "Deepgram", modes = listOf("realtime")),
            ),
        )

        harness.controller.toggle()
        harness.controller.state.first { it is DictationState.Recording }
        harness.controller.cancel()

        assertIs<DictationState.Idle>(harness.controller.state.value)
        assertEquals(1, engine.sessions.single().cancelCalls)
        assertEquals(0, engine.sessions.single().stopCalls)
        assertEquals(0, harness.recorder.cancelCalls)
        assertTrue(harness.events.isEmpty())
    }
}

class AppendTranscriptTest {

    @Test
    fun `appends with a single space separator`() {
        assertEquals("draft text new words", appendTranscript("draft text", "new words"))
    }

    @Test
    fun `does not double separators after trailing whitespace`() {
        assertEquals("draft ok", appendTranscript("draft ", "ok"))
        assertEquals("line\nok", appendTranscript("line\n", "ok"))
    }

    @Test
    fun `empty composer takes the trimmed transcript verbatim`() {
        assertEquals("hello", appendTranscript("", "  hello  "))
    }

    @Test
    fun `blank transcript leaves the text untouched`() {
        assertEquals("draft", appendTranscript("draft", "   "))
    }
}
