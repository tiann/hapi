package app.hapi.companion.feature.chat.composer

import android.graphics.Bitmap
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
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentStatus
import app.hapi.companion.feature.chat.attachments.ComposerAttachmentUi
import app.hapi.companion.ui.theme.HapiTheme
import java.io.ByteArrayOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The composer's dictation direct-send, against the web's `UnifiedButton`
 * (`ComposerButtons.tsx`) and `handleSend`'s `stopAndSend` branch
 * (`HappyComposer.tsx`): the primary is the microphone with an empty draft,
 * Stop while a take records — with a round Send beside it that ends the take
 * into a send — and a spinner that swallows Send while the take transcribes;
 * plus the Ready image chip's zoomable preview (`AttachmentItem.tsx`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ComposerDictationSendTest {
    @get:Rule val compose = createComposeRule()

    private var toggles = 0
    private var sends = 0
    private var dictationSends = 0

    // State holders so a test can move the composer through states under one setContent.
    private var composerState by mutableStateOf(ComposerUiState(text = "", isSending = false, canSteer = false))
    private var dictationState by mutableStateOf<DictationState?>(null)
    private var tray by mutableStateOf<List<ComposerAttachmentUi>>(emptyList())
    private var schedule by mutableStateOf<PendingSchedule?>(null)
    private var mounted = false

    private fun mount(
        state: ComposerUiState,
        dictation: DictationState?,
        attachments: List<ComposerAttachmentUi> = emptyList(),
        pendingSchedule: PendingSchedule? = null,
    ) {
        toggles = 0
        sends = 0
        dictationSends = 0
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
                        attachments = tray,
                        pendingSchedule = schedule,
                        dictation = dictationState,
                        onDictationToggle = { toggles += 1 },
                        onDictationSend = { dictationSends += 1 },
                    )
                }
            }
        }
        composerState = state
        dictationState = dictation
        tray = attachments
        schedule = pendingSchedule
        compose.waitForIdle()
    }

    private fun primary() = compose.onNodeWithTag("composer-primary", useUnmergedTree = true)

    /** The round Send's own circle (the tagged slot's child carries the click, label and disabled state). */
    private fun roundSend() = compose.onNode(
        hasContentDescription("Send") and hasAnyAncestor(hasTestTag("composer-dictation-send")),
        useUnmergedTree = true,
    )

    /** The node's content description is exactly [label] (the web button's `aria-label`). */
    private fun labelIs(label: String) = SemanticsMatcher("contentDescription is '$label'") { node ->
        node.config.getOrNull(SemanticsProperties.ContentDescription) == listOf(label)
    }

    // ------------------------------------------------------- the primary --

    @Test
    fun `an empty draft shows the microphone as the primary and it starts a take`() {
        mount(ComposerUiState(text = "", isSending = false, canSteer = false), dictation = DictationState.Idle)

        primary().assertIsEnabled().assert(labelIs("Start dictation"))
        primary().performClick()

        assertEquals(1, toggles)
        assertEquals(0, sends)
        assertEquals(0, dictationSends)
        // P7b: the primary already *is* the microphone, so the toolbar draws no
        // second one (web `shouldShowDraftVoiceButton` needs a draft to send).
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `an empty draft without dictation keeps the dimmed Send`() {
        mount(ComposerUiState(text = "", isSending = false, canSteer = false), dictation = null)

        primary().assertIsNotEnabled().assert(labelIs("Send"))
        compose.onAllNodesWithTag("composer-dictate", useUnmergedTree = true).assertCountEquals(0)
    }

    @Test
    fun `a draft shows Send over the microphone`() {
        mount(ComposerUiState(text = "Run the tests", isSending = false, canSteer = false), dictation = DictationState.Idle)

        primary().assertIsEnabled().assert(labelIs("Send"))
        primary().performClick()

        assertEquals(1, sends)
        assertEquals(0, toggles)
    }

    @Test
    fun `scratchlist mode with a draft keeps the amber park button`() {
        mount(
            ComposerUiState(text = "Park this", isSending = false, canSteer = false, routesToScratchlist = true),
            dictation = DictationState.Idle,
        )

        primary().assertIsEnabled().assert(labelIs("Send to scratchlist"))
    }

    @Test
    fun `a send in flight keeps its spinner over any take`() {
        mount(ComposerUiState(text = "", isSending = true, canSteer = false), dictation = DictationState.Recording(startedAtMs = 0))

        primary().assertIsNotEnabled().assert(labelIs("Send"))
        primary().performClick()
        assertEquals(0, toggles)
    }

    // ------------------------------------------------- the recording take --

    @Test
    fun `a recording take shows Stop on the primary and ends into the composer`() {
        mount(ComposerUiState(text = "", isSending = false, canSteer = false), dictation = DictationState.Recording(startedAtMs = 0))

        primary().assertIsEnabled().assert(labelIs("Stop recording"))
        primary().performClick()

        assertEquals(1, toggles)
        assertEquals(0, sends)
        assertEquals(0, dictationSends)
    }

    @Test
    fun `a recording take shows a small Send capsule beside the primary that ends the take into a send`() {
        mount(ComposerUiState(text = "typed meanwhile", isSending = false, canSteer = false), dictation = DictationState.Recording(startedAtMs = 0))

        // P7c: a 56×48 capsule 4dp before the primary — the web's 32dp disc
        // grew into the 48dp tap target the platform asks for, and kept the
        // composer card's own 20dp corner instead of a full circle.
        val capsule = roundSend().assertIsDisplayed().assertIsEnabled().assert(labelIs("Send"))
        val capsuleRect = capsule.fetchSemanticsNode().boundsInRoot
        val primaryRect = primary().fetchSemanticsNode().boundsInRoot
        val density = compose.density
        val gapPx = with(density) { 4.dp.toPx() }
        val widthPx = with(density) { 56.dp.toPx() }
        val heightPx = with(density) { 48.dp.toPx() }
        assertTrue(
            kotlin.math.abs((primaryRect.left - capsuleRect.right) - gapPx) <= 1f,
            "a 4px gap before the primary, was ${with(density) { (primaryRect.left - capsuleRect.right).toDp() }}",
        )
        assertTrue(kotlin.math.abs((capsuleRect.right - capsuleRect.left) - widthPx) <= 1f, "56 wide: ${capsuleRect.right - capsuleRect.left}px")
        assertTrue(kotlin.math.abs((capsuleRect.bottom - capsuleRect.top) - heightPx) <= 1f, "48 tall: ${capsuleRect.bottom - capsuleRect.top}px")
        // The two sends share a bottom edge, level with the toolbar row above them.
        assertTrue(
            kotlin.math.abs(capsuleRect.bottom - primaryRect.bottom) <= 1f,
            "the capsule and the primary end on the same line",
        )

        capsule.performClick()

        assertEquals(1, dictationSends)
        assertEquals(0, toggles)
        assertEquals(0, sends)
    }

    @Test
    fun `the round Send hides while the tray, a schedule or scratchlist mode blocks the direct send`() {
        val recording = DictationState.Recording(startedAtMs = 0)
        val image = chip("img", "shot.png", "image/jpeg", ComposerAttachmentStatus.Ready)
        val base = ComposerUiState(text = "", isSending = false, canSteer = false)

        mount(base, dictation = recording, attachments = listOf(image))
        roundSend().assertDoesNotExist()
        primary().assertIsEnabled().assert(labelIs("Stop recording"))

        mount(base, dictation = recording, pendingSchedule = PendingSchedule.Preset("+30m"))
        roundSend().assertDoesNotExist()

        mount(base.copy(routesToScratchlist = true), dictation = recording)
        roundSend().assertDoesNotExist()
    }

    @Test
    fun `a send in flight dims the round Send`() {
        mount(ComposerUiState(text = "", isSending = true, canSteer = false), dictation = DictationState.Recording(startedAtMs = 0))

        roundSend().assertIsNotEnabled()
        roundSend().performClick()
        assertEquals(0, dictationSends)
    }

    @Test
    fun `eligibility mirrors the web's dictationDirectSendEligible`() {
        assertTrue(dictationDirectSendEligible(recording = true, hasAttachments = false, hasSchedule = false, routesToScratchlist = false))
        assertFalse(dictationDirectSendEligible(recording = false, hasAttachments = false, hasSchedule = false, routesToScratchlist = false))
        assertFalse(dictationDirectSendEligible(recording = true, hasAttachments = true, hasSchedule = false, routesToScratchlist = false))
        assertFalse(dictationDirectSendEligible(recording = true, hasAttachments = false, hasSchedule = true, routesToScratchlist = false))
        assertFalse(dictationDirectSendEligible(recording = true, hasAttachments = false, hasSchedule = false, routesToScratchlist = true))
    }

    // ------------------------------------------------------ transcribing --

    @Test
    fun `a starting or transcribing take gates Send`() {
        for (busy in listOf(DictationState.Starting, DictationState.Transcribing)) {
            // Even with a draft typed meanwhile (web `stop`: `if (transcribingRef.current) return`).
            mount(ComposerUiState(text = "typed meanwhile", isSending = false, canSteer = false), dictation = busy)

            primary().assertIsNotEnabled().assert(labelIs("Connecting…"))
            primary().performClick()
            roundSend().assertDoesNotExist()
            assertEquals(0, sends, "$busy")
            assertEquals(0, toggles, "$busy")
            assertEquals(0, dictationSends, "$busy")
        }
    }

    @Test
    fun `the primary face follows the web's UnifiedButton order`() {
        val idle = ComposerUiState(text = "", isSending = false, canSteer = false)
        fun face(state: ComposerUiState, dictation: DictationState?, attachments: List<ComposerAttachmentUi> = emptyList()) =
            composerPrimaryFace(state, composerSendGate(state, attachments), dictation)

        assertEquals(ComposerPrimaryFace.Microphone, face(idle, DictationState.Idle))
        assertEquals(ComposerPrimaryFace.Disabled, face(idle, null))
        assertEquals(ComposerPrimaryFace.DictationBusy, face(idle, DictationState.Starting))
        assertEquals(ComposerPrimaryFace.DictationBusy, face(idle, DictationState.Transcribing))
        assertEquals(ComposerPrimaryFace.DictationRecording, face(idle, DictationState.Recording(startedAtMs = 0)))
        // A running session's empty draft (the toolbar's abort is its own button) is still the mic.
        assertEquals(ComposerPrimaryFace.Microphone, face(idle.copy(canSteer = true), DictationState.Idle))
        // A send leaving outranks everything; a recording take outranks a draft.
        assertEquals(ComposerPrimaryFace.Sending, face(idle.copy(isSending = true), DictationState.Recording(startedAtMs = 0)))
        assertEquals(ComposerPrimaryFace.DictationRecording, face(idle.copy(text = "draft"), DictationState.Recording(startedAtMs = 0)))
        // Draft → Send (or the amber park); a ready tray sends too.
        assertEquals(ComposerPrimaryFace.Send, face(idle.copy(text = "draft"), DictationState.Idle))
        assertEquals(ComposerPrimaryFace.Send, face(idle, DictationState.Idle, listOf(chip("a", "a.png", "image/png", ComposerAttachmentStatus.Ready))))
        assertEquals(
            ComposerPrimaryFace.ScratchlistSend,
            face(idle.copy(text = "draft", routesToScratchlist = true), DictationState.Idle),
        )
        // An empty draft over an unsettled tray is still the mic (web: `hasText` false → `voiceEnabled`).
        assertEquals(
            ComposerPrimaryFace.Microphone,
            face(idle, DictationState.Idle, listOf(chip("a", "a.png", "image/png", ComposerAttachmentStatus.Uploading))),
        )
    }

    // ------------------------------------------------- attachment preview --

    @Test
    fun `a Ready image chip opens the zoomable preview`() {
        mount(
            ComposerUiState(text = "", isSending = false, canSteer = false),
            dictation = null,
            attachments = listOf(chip("img", "shot.png", "image/png", ComposerAttachmentStatus.Ready, preview = jpeg(64, 48))),
        )

        val chipNode = compose.onNodeWithTag("composer-attachment-img", useUnmergedTree = true)
        chipNode.assertIsDisplayed().assertIsEnabled()
        compose.onNodeWithContentDescription("Preview shot.png", useUnmergedTree = true).assertIsDisplayed()
        compose.onNodeWithContentDescription("Close").assertDoesNotExist()

        chipNode.performClick()

        // The viewer: a full-screen dialog naming the file in its title bar, with its Close.
        compose.onNodeWithContentDescription("Close").assertIsDisplayed()
        compose.onAllNodesWithText("shot.png", useUnmergedTree = true).assertCountEquals(2)

        compose.onNodeWithContentDescription("Close").performClick()
        compose.onNodeWithContentDescription("Close").assertDoesNotExist()
    }

    @Test
    fun `a non-image or unsettled chip has no preview`() {
        val text = chip("log", "build-log.txt", "text/plain", ComposerAttachmentStatus.Ready)
        val uploading = chip("up", "upload.jpg", "image/jpeg", ComposerAttachmentStatus.Uploading, preview = jpeg(16, 16))
        val failed = chip("bad", "failed.png", "image/png", ComposerAttachmentStatus.Failed, preview = jpeg(16, 16))
        mount(ComposerUiState(text = "", isSending = false, canSteer = false), dictation = null, attachments = listOf(text, uploading, failed))

        compose.onAllNodesWithContentDescription("Preview build-log.txt", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithContentDescription("Preview upload.jpg", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithContentDescription("Preview failed.png", useUnmergedTree = true).assertCountEquals(0)
        compose.onNodeWithTag("composer-attachment-up", useUnmergedTree = true).assertIsNotEnabled().performClick()
        compose.onNodeWithTag("composer-attachment-log", useUnmergedTree = true).assertIsNotEnabled().performClick()
        compose.onNodeWithContentDescription("Close").assertDoesNotExist()
    }

    // ------------------------------------------------------------- helpers --

    private fun chip(id: String, name: String, mime: String, status: ComposerAttachmentStatus, preview: ByteArray? = null) =
        ComposerAttachmentUi(id = id, filename = name, mimeType = mime, sizeBytes = 48_500, previewBytes = preview, status = status)

    /** A small real JPEG, as the preparer makes for an image pick's `previewBytes`. */
    private fun jpeg(width: Int, height: Int): ByteArray {
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(0xFF7850C8.toInt())
        return ByteArrayOutputStream().use { out ->
            bitmap.compress(Bitmap.CompressFormat.JPEG, 90, out)
            out.toByteArray()
        }
    }
}
