package app.hapi.companion.feature.chat.composer

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentStatus
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentUi
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The primary block's voice-call faces (P7a), against the web's
 * `UnifiedButton` (`ComposerButtons.tsx`): a connecting call is the spinner,
 * a connected one the Stop, and either tap runs the one call toggle
 * (`handleClick`'s `isVoiceActive → onVoiceToggle`). The send key keeps its
 * priority — a draft is still Send while a call is up.
 *
 * P7b takes the toolbar's second copy away: one screen never shows two voice
 * switches. The compact mic appears only beside a draft (web
 * `shouldShowDraftVoiceButton`), so a call has exactly one Stop — the
 * primary's — and an empty draft has exactly one microphone.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ComposerVoiceCallTest {
    @get:Rule val compose = createComposeRule()

    private var callToggles = 0
    private var dictationToggles = 0
    private var sends = 0

    private var composerState by mutableStateOf(ComposerUiState(text = "", isSending = false, canSteer = false))
    private var callState by mutableStateOf<ComposerVoiceCall?>(null)
    private var dictationState by mutableStateOf<DictationState?>(DictationState.Idle)
    private var mounted = false

    private fun mount(
        state: ComposerUiState,
        call: ComposerVoiceCall?,
        dictation: DictationState? = DictationState.Idle,
    ) {
        callToggles = 0
        dictationToggles = 0
        sends = 0
        if (!mounted) {
            mounted = true
            compose.setContent {
                HapiTheme {
                    ChatComposer(
                        state = composerState,
                        onTextChange = {},
                        onSend = { sends += 1 },
                        onSendSteer = {},
                        onAbort = {},
                        dictation = dictationState,
                        onDictationToggle = { dictationToggles += 1 },
                        voiceCall = callState,
                        onVoiceCallToggle = { callToggles += 1 },
                    )
                }
            }
        }
        composerState = state
        callState = call
        dictationState = dictation
        compose.waitForIdle()
    }

    private fun primary() = compose.onNodeWithTag("composer-primary", useUnmergedTree = true)

    private fun mic() = compose.onNodeWithTag("composer-dictate", useUnmergedTree = true)

    private fun labelIs(label: String) = SemanticsMatcher("contentDescription is '$label'") { node ->
        node.config.getOrNull(SemanticsProperties.ContentDescription) == listOf(label)
    }

    private fun idle() = ComposerUiState(text = "", isSending = false, canSteer = false)

    // ------------------------------------------------------------ the faces --

    @Test
    fun `no call leaves the microphone as the primary`() {
        mount(idle(), call = null)

        primary().assertIsEnabled().assert(labelIs("Start dictation"))
        primary().performClick()

        assertEquals(1, dictationToggles)
        assertEquals(0, callToggles)
    }

    @Test
    fun `a connecting call spins and its tap gives the call up`() {
        mount(idle(), call = ComposerVoiceCall.Connecting)

        primary().assertIsDisplayed().assertIsEnabled().assert(labelIs("Connecting…"))
        primary().performClick()

        assertEquals(1, callToggles)
        assertEquals(0, dictationToggles)
        assertEquals(0, sends)
    }

    @Test
    fun `a connected call is the Stop and its tap ends it`() {
        mount(idle(), call = ComposerVoiceCall.Connected)

        primary().assertIsDisplayed().assertIsEnabled().assert(labelIs("End Voice Assistant"))
        primary().performClick()

        assertEquals(1, callToggles)
        assertEquals(0, dictationToggles)
        assertEquals(0, sends)
    }

    // ------------------------------------------------- the send key's priority --

    @Test
    fun `a draft keeps Send while a call is up`() {
        for (call in listOf(ComposerVoiceCall.Connecting, ComposerVoiceCall.Connected)) {
            mount(ComposerUiState(text = "typed during the call", isSending = false, canSteer = false), call)

            primary().assertIsEnabled().assert(labelIs("Send"))
            primary().performClick()

            assertEquals(1, sends, "$call")
            assertEquals(0, callToggles, "$call")
            assertEquals(0, dictationToggles, "$call")
        }
    }

    @Test
    fun `a send leaving outranks the call faces`() {
        mount(ComposerUiState(text = "", isSending = true, canSteer = false), ComposerVoiceCall.Connected)

        primary().assert(labelIs("Send"))
    }

    // ------------------------------------------- one toggle, one screen --

    @Test
    fun `a call has one Stop and no toolbar mic`() {
        mount(idle(), call = ComposerVoiceCall.Connecting)
        primary().assert(labelIs("Connecting…"))
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)

        mount(idle(), call = ComposerVoiceCall.Connected)
        primary().assert(labelIs("End Voice Assistant"))
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `an empty draft has one microphone and no toolbar mic`() {
        mount(idle(), call = null)

        primary().assertIsEnabled().assert(labelIs("Start dictation"))
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `a draft is the only state that keeps the compact mic`() {
        val draft = ComposerUiState(text = "typed during the call", isSending = false, canSteer = false)

        // A draft with no call: the primary is Send, so dictation needs the
        // compact button (web `shouldShowDraftVoiceButton`).
        mount(draft, call = null)
        primary().assert(labelIs("Send"))
        mic().assertIsDisplayed()

        // A live call beside the same draft: still one Stop — the primary's.
        mount(draft, call = ComposerVoiceCall.Connected)
        primary().assert(labelIs("Send"))
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `a take in flight keeps the primary's spinner and no compact mic`() {
        val draft = ComposerUiState(text = "typed while the take starts", isSending = false, canSteer = false)
        for (take in listOf(DictationState.Starting, DictationState.Transcribing)) {
            mount(draft, call = null, dictation = take)
            primary().assert(labelIs("Connecting…"))
            compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
        }
    }

    @Test
    fun `the compact mic's tap runs the composer's one toggle`() {
        mount(ComposerUiState(text = "dictate into this", isSending = false, canSteer = false), call = null)

        mic().performClick()

        assertEquals(1, dictationToggles)
        assertEquals(0, callToggles)
        assertEquals(0, sends)
    }

    @Test
    fun `composerShowsToolbarMic is the web's shouldShowDraftVoiceButton`() {
        val empty = idle()
        val draft = ComposerUiState(text = "draft", isSending = false, canSteer = false)
        fun shows(state: ComposerUiState, dictation: DictationState?, call: ComposerVoiceCall? = null) =
            composerShowsToolbarMic(state, composerSendGate(state, emptyList()), dictation, call)

        assertTrue(shows(draft, DictationState.Idle))
        // Nothing to send: the primary block is the microphone already.
        assertTrue(!shows(empty, DictationState.Idle))
        // The park routing owns Send, and the web refuses to start voice there.
        assertTrue(!shows(draft.copy(routesToScratchlist = true), DictationState.Idle))
        // A take in flight and a live call each own the primary's one switch.
        assertTrue(!shows(draft, DictationState.Starting))
        assertTrue(!shows(draft, DictationState.Recording(0)))
        assertTrue(!shows(draft, DictationState.Transcribing))
        assertTrue(!shows(draft, DictationState.Idle, ComposerVoiceCall.Connecting))
        assertTrue(!shows(draft, DictationState.Idle, ComposerVoiceCall.Connected))
        // No dictation controller: nothing to start.
        assertTrue(!shows(draft, null))
        // A tray alone is a draft too (an attachments-only send).
        val tray = listOf(
            ComposerAttachmentUi(
                id = "a1", filename = "log.txt", mimeType = "text/plain", sizeBytes = 10,
                previewBytes = null, status = ComposerAttachmentStatus.Ready,
            ),
        )
        assertTrue(
            composerShowsToolbarMic(
                ComposerUiState(text = "", isSending = false, canSteer = false),
                composerSendGate(empty, tray),
                DictationState.Idle,
                null,
            ),
        )
        // A send leaving owns the primary: no second switch either.
        assertTrue(!shows(draft.copy(isSending = true), DictationState.Idle))
    }

    // ------------------------------------------------------------- the faces --

    @Test
    fun `composerPrimaryFace holds the call below the send faces`() {
        val state = ComposerUiState(text = "", isSending = false, canSteer = false)
        fun face(state: ComposerUiState, call: ComposerVoiceCall?) =
            composerPrimaryFace(state, composerSendGate(state, emptyList()), DictationState.Idle, call)

        // Empty draft: the call's face is the primary one.
        assertEquals(ComposerPrimaryFace.VoiceConnecting, face(state, ComposerVoiceCall.Connecting))
        assertEquals(ComposerPrimaryFace.VoiceConnected, face(state, ComposerVoiceCall.Connected))
        // A draft keeps Send; the call is still there to end from the status bar.
        assertEquals(ComposerPrimaryFace.Send, face(state.copy(text = "draft"), ComposerVoiceCall.Connected))
        assertEquals(
            ComposerPrimaryFace.ScratchlistSend,
            face(state.copy(text = "draft", routesToScratchlist = true), ComposerVoiceCall.Connected),
        )
        // A send in flight, and a take that is not done, both outrank the call.
        assertEquals(ComposerPrimaryFace.Sending, face(state.copy(isSending = true), ComposerVoiceCall.Connected))
        assertEquals(
            ComposerPrimaryFace.DictationBusy,
            composerPrimaryFace(
                state,
                composerSendGate(state, emptyList()),
                DictationState.Starting,
                ComposerVoiceCall.Connected,
            ),
        )
        // No call: unchanged.
        assertEquals(ComposerPrimaryFace.Microphone, face(state, null))
    }

    @Test
    fun `the call face needs no dictation controller beside it`() {
        // No dictation controller, but a live call: the primary is still the
        // call's own face, and nothing else claims a voice toggle.
        mount(idle(), call = ComposerVoiceCall.Connected, dictation = null)
        primary().assert(labelIs("End Voice Assistant"))
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `a call with no dictation state keeps the primary enabled`() {
        mount(idle(), call = ComposerVoiceCall.Connecting, dictation = null)

        primary().assertIsEnabled().assert(labelIs("Connecting…"))
        primary().performClick()
        assertEquals(1, callToggles)
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }
}
