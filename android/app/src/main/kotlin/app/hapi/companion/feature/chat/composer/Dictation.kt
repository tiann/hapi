package app.hapi.companion.feature.chat.composer

import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.TranscriptionProviderInfo
import app.hapi.protocol.wire.TranscriptionProvidersResponse
import app.hapi.protocol.wire.TranscriptionResponse
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Append a finished transcript to the composer text with a single space
 * separator (web `appendTranscript`, `useDictation.ts`).
 */
fun appendTranscript(text: String, transcript: String): String {
    val addition = transcript.trim()
    if (addition.isEmpty()) return text
    if (text.isEmpty()) return addition
    val separator = if (text.last().isWhitespace()) "" else " "
    return "$text$separator$addition"
}

/**
 * Web `recoverFailedVoiceSend`: a stop-and-send that failed puts its text
 * back only into a composer that stayed empty — what the user typed since
 * is theirs (web `if (!config.getCurrentText().trim()) onTextChange(failedText)`).
 * Null when there is nothing to put back.
 */
fun restoreUnsentDictationText(currentText: String, unsentText: String?): String? =
    unsentText?.takeIf { it.isNotBlank() && currentText.isBlank() }

/** Transport seam over the hub's two dictation endpoints (fake in tests). */
interface DictationApi {
    /** `GET /api/voice/transcription/providers`. */
    suspend fun transcriptionProviders(): TranscriptionProvidersResponse

    /** `POST /api/voice/transcription` (multipart, `mode=standard`). */
    suspend fun transcribe(
        audio: ByteArray,
        filename: String,
        mimeType: String,
        provider: String,
        language: String?,
    ): TranscriptionResponse
}

/** Production [DictationApi] over [HapiApi]. */
class HapiDictationApi(private val api: HapiApi) : DictationApi {
    override suspend fun transcriptionProviders(): TranscriptionProvidersResponse =
        api.getTranscriptionProviders()

    override suspend fun transcribe(
        audio: ByteArray,
        filename: String,
        mimeType: String,
        provider: String,
        language: String?,
    ): TranscriptionResponse =
        api.transcribeVoice(audio, filename, mimeType, provider, mode = "standard", language = language)
}

/**
 * Recorder seam (production: [MediaRecorderDictation] — AAC/m4a via the
 * framework `MediaRecorder`; tests: scripted bytes).
 */
interface DictationRecorder {
    /** Container filename the produced audio should upload under (`speech.m4a`). */
    val filename: String

    /** MIME type of the produced audio (`audio/mp4`). */
    val mimeType: String

    /** Begin capturing; throws when the microphone cannot be opened. */
    fun start()

    /** Stop and finalize the take; the recorded bytes, or null when nothing usable was captured. */
    fun stop(): ByteArray?

    /** Abandon the take, discarding any captured data. */
    fun cancel()
}

/** The mic button / recording chip state machine. */
sealed interface DictationState {
    /** No take in progress — mic button shows the idle glyph. */
    data object Idle : DictationState

    /** Provider discovery / recorder spin-up after the first press. */
    data object Starting : DictationState

    /**
     * Capturing; the chip derives elapsed time from [startedAtMs]. [partial]
     * carries the streaming (interim) preview while a realtime take runs —
     * empty for standard (upload) dictation (slice C-③).
     */
    data class Recording(val startedAtMs: Long, val partial: String = "") : DictationState

    /** Final flush / upload + transcription in flight — mic button shows a spinner. */
    data object Transcribing : DictationState
}

/** One-shot dictation outcomes for the screen. */
sealed interface DictationEvent {
    /** Final transcript — append to the composer via [appendTranscript]. */
    data class Transcribed(val text: String) : DictationEvent

    /**
     * A [DictationController.stopAndSend] take finished: [text] is the
     * composer text captured at the tap joined with the final transcript
     * (web `appendTranscript(pendingSend.initialText, transcribedText)`),
     * ready to go out as one message (`sendVoiceMessage`). Not blank.
     */
    data class SendTranscript(val text: String) : DictationEvent

    /** The hub has no transcription provider configured. */
    data object NoProvider : DictationEvent

    /**
     * Recording or transcription failed (snackbar). [kind] localizes at the
     * UI layer; [detail] is server/exception text shown verbatim when present.
     * [unsentText] is the composer text a [DictationController.stopAndSend]
     * took when the take failed (web `recoverFailedVoiceSend`'s
     * `failedText`): the screen puts it back into a composer that stayed
     * empty; null for an ordinary take, which appended nothing.
     */
    data class Error(
        val kind: DictationErrorKind,
        val detail: String? = null,
        val unsentText: String? = null,
    ) : DictationEvent
}

/** Semantic dictation failure kinds (B-M5a) — resolved to strings by the UI. */
enum class DictationErrorKind {
    StartFailed,
    HubUnreachable,
    RecordingFailed,
    NoAudio,
    TranscriptionFailed,
}

/**
 * Web `resolveProvider` (`useVoiceInputPreferences.ts`) adapted to the
 * standard-only pipeline: the stored choice wins while the hub still offers it
 * with `standard`; otherwise the first standard-capable provider in the hub's
 * own preference order. Realtime-only entries (`browser-local`) never qualify.
 */
fun resolveStandardProvider(
    preferredId: String?,
    providers: List<TranscriptionProviderInfo>,
): TranscriptionProviderInfo? {
    val standard = providers.filter { it.modes.contains("standard") }
    return standard.firstOrNull { it.id == preferredId } ?: standard.firstOrNull()
}

/** Stored provider + mode win if usable by Android; otherwise use the hub's preference order. */
fun resolveProviderChoice(
    preferredId: String?,
    preferredMode: String?,
    providers: List<TranscriptionProviderInfo>,
    engine: RealtimeDictationEngine?,
): Pair<String, Boolean>? {
    val usable = availableDictationProviders(providers, engine?.supportedProviders.orEmpty())
    val chosen = usable.firstOrNull { it.id == preferredId } ?: usable.firstOrNull() ?: return null
    val mode = preferredMode?.takeIf { it in chosen.modes } ?: chosen.modes.first()
    return chosen.id to (mode == "realtime")
}

/**
 * Press-to-toggle dictation (B-M3ce, realtime in C-③):
 * [refreshAvailability] discovers a provider on chat entry
 * (`GET /providers`, resolving the stored provider/mode preference like the
 * web's `useVoiceInputPreferences` — realtime only when the stored mode asks
 * for it and the [realtimeEngine] can drive it). The first [toggle]
 * reuses it (or discovers one) and starts the take — a streaming session for
 * realtime providers (interim previews land in
 * [DictationState.Recording.partial], the final transcript in
 * [DictationEvent.Transcribed]) or the recorder + `POST /api/voice/transcription`
 * otherwise. The second press stops the take; [cancel] abandons it.
 * [stopAndSend] is the web's `stopAndSend` (`useDictation.ts`): the second
 * press that also hands the take a message to send once the final
 * transcript lands ([DictationEvent.SendTranscript]).
 *
 * Web reference: `useDictation.ts` / `useRealtimeDictation.ts`. Android
 * dispatches Deepgram and ElevenLabs realtime takes; the language preference
 * (`hapi-voice-lang`) is passed to the standard upload or the provider adapter.
 *
 * Plain constructor over seams — JVM tests drive it with fakes.
 */
class DictationController(
    private val api: DictationApi,
    private val recorder: DictationRecorder,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val preferredProviderId: () -> String? = { null },
    private val languageCode: () -> String? = { null },
    /**
     * Stored transcription mode (`hapi-transcription-mode` twin; "standard" /
     * "realtime"). Null = the chosen provider's own first mode decides (web
     * `resolveMode` default), which is `standard` for every server-side
     * provider today.
     */
    private val preferredMode: () -> String? = { null },
    /** Streaming engine; null = standard (upload) dictation only. */
    private val realtimeEngine: RealtimeDictationEngine? = null,
) {
    private val _state = MutableStateFlow<DictationState>(DictationState.Idle)
    val state: StateFlow<DictationState> = _state.asStateFlow()

    /** Hidden until the hub confirms a usable provider. */
    private val _isAvailable = MutableStateFlow(false)
    val isAvailable: StateFlow<Boolean> = _isAvailable.asStateFlow()

    private val _events = MutableSharedFlow<DictationEvent>(extraBufferCapacity = 8)
    val events: SharedFlow<DictationEvent> = _events.asSharedFlow()

    /** Reused across takes; refreshed when the composer appears. */
    private var cachedChoice: ProviderChoice? = null

    /** Socket callbacks, UI actions and recorder work can run on different threads. */
    private val realtimeLock = Any()
    private var realtimeTake: RealtimeTake? = null

    /**
     * The provider+mode preference the cache was resolved under. A settings
     * change (different stored id or mode) invalidates the memoized provider
     * so the next take re-resolves; unchanged preferences keep discovery to
     * one call.
     */
    private var cachedForPreference: Pair<String?, String?>? = null

    private var job: Job? = null
    private var refreshingAvailability = false

    /**
     * The composer text a [stopAndSend] took (web `sendOnFinishRef`'s
     * `initialText`), or null while no send waits on the take. Read and
     * cleared where the transcript lands, under [realtimeLock] (socket
     * callbacks and the upload coroutine land on different threads).
     */
    private var pendingSendInitialText: String? = null

    /** The pending stop-and-send, taken (web `sendOnFinishRef` read-and-clear). */
    private fun takePendingSend(): String? = synchronized(realtimeLock) {
        val pending = pendingSendInitialText
        pendingSendInitialText = null
        pending
    }

    /**
     * The event a final transcript becomes: the message a pending
     * stop-and-send waits for (web `appendTranscript(initialText, text)`, sent
     * only when not blank), else the transcript for the composer; none when
     * a pending send's message would be blank.
     */
    private fun transcriptEvent(pendingSend: String?, text: String): DictationEvent? {
        if (pendingSend == null) return DictationEvent.Transcribed(text)
        return appendTranscript(pendingSend, text).takeIf { it.isNotBlank() }?.let(DictationEvent::SendTranscript)
    }

    /** The upload path's final transcript (the realtime take settles inside its own lock). */
    private fun finishTranscript(text: String) {
        transcriptEvent(takePendingSend(), text)?.let(_events::tryEmit)
    }

    /** A failed take; one a stop-and-send waited on hands its text back with the error. */
    private fun failTake(kind: DictationErrorKind, detail: String?): DictationEvent.Error =
        DictationEvent.Error(kind, detail, unsentText = takePendingSend())

    /** A changed settings preference invalidates the cached provider choice. */
    private fun invalidateCacheOnPreferenceChange() {
        val preference = preferredProviderId() to preferredMode()
        if (cachedForPreference != preference) {
            cachedForPreference = preference
            cachedChoice = null
        }
    }

    /** `id` + whether the realtime engine drives it (else standard upload). */
    private data class ProviderChoice(val id: String, val realtime: Boolean)

    private inner class RealtimeTake : RealtimeTranscriptionCallbacks {
        var session: RealtimeTranscriptionSession? = null
        var partial = ""

        // Publish Recording only after start() returns and the session can be stopped.
        override fun onConnected() = Unit

        override fun onPartial(text: String) {
            synchronized(realtimeLock) {
                if (realtimeTake !== this) return
                partial = text
                val current = _state.value as? DictationState.Recording ?: return
                _state.value = current.copy(partial = text)
            }
        }

        override fun onFinal(text: String) = complete(transcript = text)

        override fun onError(error: Throwable) =
            complete(error = DictationErrorKind.TranscriptionFailed to error.message)

        /** Settles the take under [realtimeLock]: a final transcript, a failure, or a bare reset. */
        fun complete(transcript: String? = null, error: Pair<DictationErrorKind, String?>? = null) {
            synchronized(realtimeLock) {
                if (realtimeTake !== this) return
                realtimeTake = null
                val pending = pendingSendInitialText
                pendingSendInitialText = null
                val event = when {
                    transcript != null -> transcriptEvent(pending, transcript)
                    error != null -> DictationEvent.Error(error.first, error.second, unsentText = pending)
                    else -> null
                }
                if (event != null) _events.tryEmit(event)
                _state.value = DictationState.Idle
            }
        }
    }

    /** Silent preflight; no microphone access or notices on chat entry. */
    suspend fun refreshAvailability() {
        if (_state.value != DictationState.Idle || refreshingAvailability) return
        refreshingAvailability = true
        cachedChoice = null
        _isAvailable.value = false
        try {
            cachedChoice = discoverProvider(reportErrors = false)
            _isAvailable.value = cachedChoice != null
        } finally {
            refreshingAvailability = false
        }
    }

    /** Mic button press: Idle → record, Recording → stop + transcribe. */
    fun toggle() {
        when (_state.value) {
            DictationState.Idle -> startRecording()
            is DictationState.Recording -> stopAndTranscribe()
            // Starting/Transcribing: an operation is already in flight.
            DictationState.Starting, DictationState.Transcribing -> Unit
        }
    }

    /**
     * Web `stopAndSend` (`useDictation.ts`): end the take and, once its final
     * transcript lands, hand back [initialText] joined with it as one message
     * ([DictationEvent.SendTranscript]) instead of appending to the composer
     * — the composer is the caller's to clear first, as `handleSend` does. A
     * take that fails gives the text back with its error
     * ([DictationEvent.Error.unsentText]).
     *
     * Only a [DictationState.Recording] take can end this way: nothing is in
     * flight otherwise, and one already transcribing is left to finish its
     * own send (web `stop`: `if (transcribingRef.current) return`).
     */
    fun stopAndSend(initialText: String) {
        stopAndTranscribe(sendText = initialText)
    }

    /** Discard a live take or in-flight realtime connection/commit, and any send that waited on it. */
    fun cancel() {
        val take = synchronized(realtimeLock) {
            val current = realtimeTake
            if (_state.value !is DictationState.Recording && current == null) return
            realtimeTake = null
            pendingSendInitialText = null
            _state.value = DictationState.Idle
            current
        }
        if (take == null) {
            runCatching { recorder.cancel() }
        } else {
            val session = take.session
            if (session != null) runCatching { session.cancel() } else job?.cancel()
        }
    }

    private fun startRecording() {
        if (job?.isActive == true || refreshingAvailability) return
        _state.value = DictationState.Starting
        job = scope.launch {
            invalidateCacheOnPreferenceChange()
            val choice = cachedChoice ?: discoverProvider() ?: run {
                _state.value = DictationState.Idle
                return@launch
            }
            cachedChoice = choice
            _isAvailable.value = true
            if (choice.realtime && realtimeEngine != null) {
                startRealtime(choice.id)
            } else {
                startStandard()
            }
        }
    }

    private suspend fun startStandard() {
        try {
            recorder.start()
            _state.value = DictationState.Recording(now())
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            _events.tryEmit(DictationEvent.Error(DictationErrorKind.StartFailed, error.message))
            _state.value = DictationState.Idle
        }
    }

    private suspend fun startRealtime(providerId: String) {
        val engine = realtimeEngine ?: return startStandard()
        val take = RealtimeTake()
        synchronized(realtimeLock) { realtimeTake = take }
        var session: RealtimeTranscriptionSession? = null
        try {
            val connected = engine.start(providerId, languageCode(), take)
            session = connected
            currentCoroutineContext().ensureActive()
            val installed = synchronized(realtimeLock) {
                if (realtimeTake !== take) {
                    false
                } else {
                    take.session = connected
                    _state.value = DictationState.Recording(now(), take.partial)
                    true
                }
            }
            if (!installed) runCatching { connected.cancel() }
        } catch (cancellation: CancellationException) {
            take.complete()
            runCatching { session?.cancel() }
            throw cancellation
        } catch (error: Exception) {
            take.complete(error = DictationErrorKind.StartFailed to error.message)
            runCatching { session?.cancel() }
        }
    }

    /** @return the chosen provider, or null; preflight suppresses failure events. */
    private suspend fun discoverProvider(reportErrors: Boolean = true): ProviderChoice? {
        val providers = try {
            api.transcriptionProviders().providers
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (error: Exception) {
            if (reportErrors) {
                _events.tryEmit(DictationEvent.Error(DictationErrorKind.HubUnreachable, error.message))
            }
            return null
        }
        val resolved = resolveProviderChoice(
            preferredId = preferredProviderId(),
            preferredMode = preferredMode(),
            providers = providers,
            engine = realtimeEngine,
        )
        if (resolved == null && reportErrors) {
            _events.tryEmit(DictationEvent.NoProvider)
        }
        return resolved?.let { (id, realtime) -> ProviderChoice(id, realtime) }
    }

    /**
     * Second press: Recording → Transcribing. With [sendText] (a
     * [stopAndSend]) the take owes a message once the transcript lands; the
     * text is noted under the lock before the state moves, so whichever way
     * the take settles sees it.
     */
    private fun stopAndTranscribe(sendText: String? = null) {
        val take = synchronized(realtimeLock) {
            if (_state.value !is DictationState.Recording) return
            if (sendText != null) pendingSendInitialText = sendText
            _state.value = DictationState.Transcribing
            realtimeTake
        }
        if (take != null) {
            val session = checkNotNull(take.session) // installed before Recording is published
            job = scope.launch {
                try {
                    // onFinal / onError land via the callbacks inside stop().
                    session.stop()
                } catch (cancellation: CancellationException) {
                    throw cancellation
                } catch (error: Exception) {
                    take.complete(error = DictationErrorKind.TranscriptionFailed to error.message)
                } finally {
                    take.complete()
                }
            }
            return
        }
        val provider = checkNotNull(cachedChoice).id // cached before Recording is published
        job = scope.launch {
            val audio = try {
                recorder.stop()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(failTake(DictationErrorKind.RecordingFailed, error.message))
                _state.value = DictationState.Idle
                return@launch
            }
            if (audio == null || audio.isEmpty()) {
                _events.tryEmit(failTake(DictationErrorKind.NoAudio, null))
                _state.value = DictationState.Idle
                return@launch
            }
            try {
                val result = api.transcribe(
                    audio = audio,
                    filename = recorder.filename,
                    mimeType = recorder.mimeType,
                    provider = provider,
                    language = languageCode(),
                )
                finishTranscript(result.text)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (error: Exception) {
                _events.tryEmit(failTake(DictationErrorKind.TranscriptionFailed, error.message))
            } finally {
                _state.value = DictationState.Idle
            }
        }
    }
}
