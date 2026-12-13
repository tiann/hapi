package app.hapi.companion.feature.settings

import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.voice.ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_IDENTITY_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_SYSTEM_PROMPT_MAX_LENGTH
import app.hapi.protocol.voice.getVoicePlatformFixturesPreview
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Web `VoiceDiagnosticsControls` on the Advanced page: the read-only prompt
 * card — the backend and language in play, the prompt budget, the composed
 * size in bytes, and whether that budget trimmed the prompt. The card's own
 * sentences are the P6g batch's (`strings_p6g_voice.xml`); the numbers come
 * from the same composition a session sends (`resolveComposedVoiceSystemPrompt`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class VoiceDiagnosticsTest {

    @get:Rule
    val composeRule = createComposeRule()

    private fun render(diagnostics: VoicePromptDiagnostics, settings: VoiceSettings = VoiceSettings()) {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceAdvancedContent(
                    settings = settings,
                    effectiveBackend = diagnostics.backend,
                    diagnostics = diagnostics,
                    onSetPreset = {},
                    onSetIdentity = {},
                    onSetCharacter = {},
                    onBack = {},
                )
            }
        }
    }

    /** The card is the last section: scroll to it, then read one row's value. */
    private fun valueOf(tag: String, value: String) {
        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        composeRule.onNodeWithTag(tag, useUnmergedTree = true).assertExists()
        composeRule.onNodeWithText(value, useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun `the card names the backend, the language, the budget, the size and the trimming`() {
        val settings = VoiceSettings()
        val elevenLabs = voicePromptDiagnostics(settings, language = null, backend = "elevenlabs")
        render(elevenLabs, settings)

        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        composeRule.onNodeWithText("Prompt diagnostics").assertIsDisplayed()
        valueOf("voice-diagnostics-provider", "ElevenLabs")
        valueOf("voice-diagnostics-language", "Auto-detect")
        valueOf("voice-diagnostics-budget", "$ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES B")
        valueOf("voice-diagnostics-composed", "${elevenLabs.composedBytes} B")
        valueOf("voice-diagnostics-trimming", "Not trimmed")
    }

    @Test
    fun `the diagnostics follow the backend, the language and the ElevenLabs wire cap`() {
        val settings = VoiceSettings(preset = VoicePersonalityPreset.WARM, identity = "You are Ada.")
        val elevenLabs = voicePromptDiagnostics(settings, language = null, backend = "elevenlabs")
        // ElevenLabs carry no language block unless one is set explicitly, and do have a wire cap.
        assertEquals("elevenlabs", elevenLabs.backend)
        assertEquals(null, elevenLabs.language)
        assertEquals(ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES, elevenLabs.wireBudgetBytes)
        assertEquals(VOICE_SYSTEM_PROMPT_MAX_LENGTH, elevenLabs.storageBudgetChars)
        assertFalse(elevenLabs.truncated)
        assertTrue(elevenLabs.composedBytes > 0)

        // The other backends carry the language block (auto when unset) and no wire cap.
        val geminiAuto = voicePromptDiagnostics(settings, language = null, backend = "gemini-live")
        val geminiRussian = voicePromptDiagnostics(settings, language = "ru", backend = "gemini-live")
        assertEquals(null, geminiAuto.wireBudgetBytes)
        assertFalse(geminiAuto.truncated)
        assertNotEquals(elevenLabs.composedBytes, geminiAuto.composedBytes, "the backend changed the composition")
        assertNotEquals(geminiAuto.composedBytes, geminiRussian.composedBytes, "the language changed the composition")
        assertEquals("ru", geminiRussian.language)

        // No backend at all: still a size to report, but neither a cap nor a trimming.
        val none = voicePromptDiagnostics(settings, language = null, backend = null)
        assertEquals(null, none.backend)
        assertEquals(null, none.wireBudgetBytes)
        assertFalse(none.truncated)

        // Layers at the web's own caps overflow ElevenLabs' wire budget, while the same
        // layers sit untouched under the local storage cap that Qwen composes against.
        val long = VoiceSettings(
            identity = "x".repeat(VOICE_IDENTITY_MAX_LENGTH),
            character = "y".repeat(VOICE_CHARACTER_MAX_LENGTH),
        )
        val trimmed = voicePromptDiagnostics(long, language = null, backend = "elevenlabs")
        assertTrue(trimmed.truncated)
        assertTrue(trimmed.composedBytes <= ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES)
        val intact = voicePromptDiagnostics(long, language = null, backend = "qwen-realtime")
        assertFalse(intact.truncated)
        assertTrue(intact.composedBytes > ELEVENLABS_WEBRTC_PROMPT_MAX_BYTES)
    }

    @Test
    fun `a trimmed prompt and an unselected backend read as themselves`() {
        render(
            VoicePromptDiagnostics(
                backend = null,
                language = "ru-RU",
                wireBudgetBytes = null,
                composedBytes = 1_234,
                truncated = true,
            ),
        )
        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        valueOf("voice-diagnostics-provider", "Not selected")
        valueOf("voice-diagnostics-language", "Russian (Русский)")
        valueOf("voice-diagnostics-budget", "$VOICE_SYSTEM_PROMPT_MAX_LENGTH chars")
        valueOf("voice-diagnostics-composed", "1234 B")
        valueOf("voice-diagnostics-trimming", "Trimmed to fit")
    }

    /** The card writes nothing: its five rows carry no action at all. */
    @Test
    fun `the card offers no editable control`() {
        render(voicePromptDiagnostics(VoiceSettings(), language = null, backend = "gemini-live"))
        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        for (tag in listOf(
            "voice-diagnostics-provider",
            "voice-diagnostics-language",
            "voice-diagnostics-budget",
            "voice-diagnostics-composed",
            "voice-diagnostics-trimming",
        )) {
            composeRule.onNodeWithTag(tag, useUnmergedTree = true).assertHasNoClickAction()
        }
    }

    // ------------------------------------------------- P6j: the notice line --

    /**
     * Web `VoiceDiagnosticsControls`'s `contextNotice` line: what the last voice
     * session said of its context, read back from the store the controller
     * wrote ([VoiceSettings.contextNotice]) — and no row at all when the last
     * session had nothing to say.
     */
    @Test
    fun `the last session's context notice is a row of its own`() {
        val notice = "Streaming 2 context update(s) after connect (4 older messages)."
        val settings = VoiceSettings(contextNotice = notice)
        render(voicePromptDiagnostics(settings, language = null, backend = "gemini-live"), settings)

        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        composeRule.onNodeWithTag("voice-diagnostics-context-notice").performScrollTo().assertExists()
        composeRule.onNodeWithText("Last voice session").assertIsDisplayed()
        composeRule.onNodeWithText(notice).assertIsDisplayed()
    }

    @Test
    fun `a session with nothing to say leaves no notice row`() {
        val settings = VoiceSettings()
        render(voicePromptDiagnostics(settings, language = null, backend = "gemini-live"), settings)
        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        composeRule.onNodeWithTag("voice-diagnostics-context-notice").assertDoesNotExist()
        composeRule.onAllNodesWithText("Last voice session").assertCountEquals(0)
    }

    // ---------------------------------------------- P6j: the fixtures fold --

    /**
     * Web `VoiceAdvancedControls.tsx`'s fixtures block: folded away until asked
     * for, then the read-only document in a panel — the shipped rules, never a
     * control.
     */
    @Test
    fun `the fixtures stay folded until the header is tapped`() {
        val settings = VoiceSettings()
        render(voicePromptDiagnostics(settings, language = null, backend = "gemini-live"), settings)
        composeRule.onNodeWithTag("voice-diagnostics").performScrollTo()
        composeRule.onNodeWithTag("voice-fixtures-header").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("voice-fixtures-body").assertDoesNotExist()

        composeRule.onNodeWithTag("voice-fixtures-header").performClick()
        composeRule.onNodeWithTag("voice-fixtures-body").performScrollTo().assertExists()
        composeRule.onNodeWithText("Platform rules (read-only)").assertExists()
        // The document itself, for the backend in play: the shared rules and Gemini Live's own section.
        composeRule.onNodeWithText("# CRITICAL RULE - Tool Usage", substring = true).assertExists()
        composeRule.onNodeWithText("# Gemini Live", substring = true).assertExists()
        composeRule.onNodeWithText("ElevenLabs ConvAI", substring = true).assertDoesNotExist()
        composeRule.onNodeWithTag("voice-fixtures-body", useUnmergedTree = true).assertHasNoClickAction()
    }

    /**
     * P6j's narrowing: the shared document is every backend's, the section that
     * follows it is the one this backend adds — and ElevenLabs has no channel
     * here (`ELEVENLABS_UNSUPPORTED`), so its section never appears.
     */
    @Test
    fun `the fixtures preview shows the shared rules plus only the effective backend's own`() {
        val shared = getVoicePlatformFixturesPreview()
        assertTrue(shared.startsWith("# CRITICAL RULE - Tool Usage"))

        // ElevenLabs: the app has no WebRTC channel, so the offer's own section is not shown.
        assertFalse(previewOf("elevenlabs").contains("ElevenLabs ConvAI"), "an ElevenLabs-only section was shown")
        assertEquals(shared, previewOf("elevenlabs"))
        // No backend at all: the shared document, nothing backend-specific.
        assertEquals(shared, previewOf(null))

        // Gemini Live and Qwen Realtime each get their own section, and not the other's.
        val gemini = previewOf("gemini-live")
        assertTrue(gemini.startsWith(shared))
        assertTrue(gemini.contains("# Gemini Live"))
        assertFalse(gemini.contains("# Qwen Realtime"))
        assertFalse(gemini.contains("ElevenLabs ConvAI"))

        val qwen = previewOf("qwen-realtime")
        assertTrue(qwen.startsWith(shared))
        assertTrue(qwen.contains("# Qwen Realtime"))
        assertFalse(qwen.contains("# Gemini Live"))
        assertFalse(qwen.contains("ElevenLabs ConvAI"))

        // The card is handed exactly that text, and follows the backend it is told about.
        assertEquals(gemini, voicePromptDiagnostics(VoiceSettings(), language = null, backend = "gemini-live").fixturesPreview)
        assertEquals(shared, voicePromptDiagnostics(VoiceSettings(), language = null, backend = "elevenlabs").fixturesPreview)
    }

    private fun previewOf(backend: String?): String = voicePromptDiagnostics(VoiceSettings(), language = null, backend).fixturesPreview
}
