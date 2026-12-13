package app.hapi.companion.feature.settings

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.voice.VOICE_CHARACTER_MAX_LENGTH
import app.hapi.protocol.voice.VOICE_IDENTITY_MAX_LENGTH
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Web `VoicePersonaControls` and `VoiceSoundsControls` on the Advanced page:
 * the identity and character parts with their marks, resets and the append of
 * the preset's delivery text, the preset's hint and the composed note once
 * anything differs from the defaults, and the per-backend sounds — the Gemini
 * affective-dialog switch, the Qwen note, and the select-a-backend note.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class VoicePersonaAdvancedTest {

    @get:Rule
    val composeRule = createComposeRule()

    /**
     * The switches a reader meets, in page order: a settings switch row is one
     * `switch` (the row) with the thumb inside it hidden from accessibility,
     * which the semantics tree still holds — so the thumb is left out here.
     */
    private fun switches() = composeRule.onAllNodes(
        isToggleable() and SemanticsMatcher.keyNotDefined(SemanticsProperties.HideFromAccessibility),
    )

    private class Recording {
        var identity = ""
        var character = ""
        var resets = 0
        var appends = 0
        var affective: Boolean? = null
    }

    private fun setContent(settings: VoiceSettings, backend: String?, recording: Recording) {
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceAdvancedContent(
                    settings = settings,
                    effectiveBackend = backend,
                    onSetPreset = {},
                    onSetIdentity = { recording.identity = it },
                    onSetCharacter = { recording.character = it },
                    onResetIdentity = { recording.identity = "" },
                    onResetCharacter = { recording.character = "" },
                    onAppendPresetDelivery = { recording.appends++ },
                    onResetPersonalityLayers = { recording.resets++ },
                    onSetGeminiAffectiveDialog = { recording.affective = it },
                    onBack = {},
                )
            }
        }
    }

    @Test
    fun `a customized persona shows its marks, the append and reset controls, the preset hint and the composed note`() {
        val recording = Recording()
        setContent(
            VoiceSettings(preset = VoicePersonalityPreset.WARM, identity = "# Identity\n\nYou are Ada.", geminiAffectiveDialog = true),
            backend = "gemini-live",
            recording = recording,
        )
        // Collapsed by default, as on the web; the badge sits on the preset header.
        composeRule.onNodeWithTag("voice-preset-header").performScrollTo()
        // The header row is clickable, so its children's semantics merge into it: read the badge in the unmerged tree.
        composeRule.onNodeWithTag("voice-customized-badge", useUnmergedTree = true).assertIsDisplayed()
        composeRule.onNodeWithText("customized", useUnmergedTree = true).assertIsDisplayed()
        composeRule.onNodeWithTag("voice-identity-input").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-character-input").assertDoesNotExist()

        composeRule.onNodeWithTag("voice-identity-header").performClick()
        composeRule.onNodeWithTag("voice-identity-status").assertIsDisplayed()
        composeRule.onNodeWithText("Custom identity").assertIsDisplayed()
        composeRule.onNodeWithText("Reset identity").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("voice-identity-input").performTextReplacement("You are the overseer.")
        assertEquals("You are the overseer.", recording.identity)
        composeRule.onNodeWithTag("voice-identity-input").performTextReplacement("x".repeat(VOICE_IDENTITY_MAX_LENGTH + 500))
        assertEquals(VOICE_IDENTITY_MAX_LENGTH, recording.identity.length)
        composeRule.onNodeWithTag("voice-identity-reset").performScrollTo().performClick()
        assertEquals("", recording.identity)

        composeRule.onNodeWithTag("voice-character-header").performScrollTo().performClick()
        // Warm has delivery text, so the web's append button is there; it only appends.
        composeRule.onNodeWithTag("voice-character-append-preset").performScrollTo().assertIsDisplayed().performClick()
        assertEquals(1, recording.appends)
        composeRule.onNodeWithTag("voice-character-input").performTextReplacement("y".repeat(VOICE_CHARACTER_MAX_LENGTH + 500))
        assertEquals(VOICE_CHARACTER_MAX_LENGTH, recording.character.length)
        composeRule.onNodeWithTag("voice-character-reset").performScrollTo().performClick()
        assertEquals("", recording.character)
        composeRule.onNodeWithTag("voice-layers-reset-all").performScrollTo().performClick()
        assertEquals(1, recording.resets)

        composeRule.onNodeWithTag("voice-preset-header").performScrollTo().performClick()
        composeRule.onNodeWithTag("voice-preset-description").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("More animated delivery; ElevenLabs audio tags when available.").assertIsDisplayed()
        composeRule.onNodeWithTag("voice-layers-composed-note").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Runtime prompt = platform rules + your identity + character (all backends).").assertIsDisplayed()
        composeRule.onNodeWithText("Presets adjust ElevenLabs TTS sliders and optional delivery wording (character layer).").assertIsDisplayed()

        // Sounds for Gemini Live: the affective-dialog switch (the only toggle left since P6e dropped the
        // chimes and the diagnostic log, which had no reader) and its hint; the other backends' notes are not shown.
        val switches = switches()
        assertEquals(1, switches.fetchSemanticsNodes().size)
        switches[0].performScrollTo().assertIsOn()
        switches[0].performClick()
        assertEquals(false, recording.affective)
        composeRule.onNodeWithText("Adapt delivery to your tone (Gemini v1alpha).").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Gemini Live").assertIsDisplayed()
        composeRule.onNodeWithTag("voice-sounds-qwen-hint").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-sounds-select-backend").assertDoesNotExist()
    }

    @Test
    fun `the default persona carries no badge, no append for a preset without delivery text, and no composed note`() {
        val recording = Recording()
        setContent(VoiceSettings(), backend = "qwen-realtime", recording = recording)
        composeRule.onNodeWithTag("voice-customized-badge", useUnmergedTree = true).assertDoesNotExist()

        composeRule.onNodeWithTag("voice-identity-header").performClick()
        composeRule.onNodeWithText("Bundled default identity").assertIsDisplayed()
        composeRule.onNodeWithText("Reset identity").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("voice-character-header").performScrollTo().performClick()
        composeRule.onNodeWithTag("voice-character-append-preset").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-character-reset").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("voice-layers-reset-all").performScrollTo().assertIsDisplayed()

        composeRule.onNodeWithTag("voice-preset-header").performScrollTo().performClick()
        composeRule.onNodeWithTag("voice-preset-description").performScrollTo()
        composeRule.onNodeWithText("Warm and focused — good for everyday task work.").assertIsDisplayed()
        composeRule.onNodeWithTag("voice-layers-composed-note").assertDoesNotExist()

        // Sounds for Qwen: the web's note and nothing of the other backends.
        composeRule.onNodeWithTag("voice-sounds-qwen-hint").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Qwen has no TTS sliders here — edit the voice system prompt above; emotion adapts from your speech.").assertIsDisplayed()
        composeRule.onNodeWithTag("voice-affective-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-sounds-select-backend").assertDoesNotExist()
    }

    @Test
    fun `a switch that is off reads off`() {
        setContent(VoiceSettings(geminiAffectiveDialog = false), backend = "gemini-live", recording = Recording())
        switches()[0].performScrollTo().assertIsOff()
    }

    @Test
    fun `without a backend the sounds ask for one`() {
        setContent(VoiceSettings(), backend = null, recording = Recording())
        composeRule.onNodeWithTag("voice-sounds-select-backend").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Per-backend sliders appear when a voice backend is selected.").assertIsDisplayed()
        composeRule.onNodeWithTag("voice-affective-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-sounds-qwen-hint").assertDoesNotExist()
    }

    @Test
    fun `elevenlabs has no sounds section at all`() {
        // ElevenLabs has only TTS sliders on the web; natively nothing is left once the chimes and the
        // diagnostic log are gone, so the page shows no empty "Voice sounds" section and no switches.
        setContent(VoiceSettings(), backend = "elevenlabs", recording = Recording())
        composeRule.onNodeWithTag("voice-sounds-select-backend").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-affective-dialog").assertDoesNotExist()
        composeRule.onNodeWithTag("voice-sounds-qwen-hint").assertDoesNotExist()
        composeRule.onNodeWithText("Voice sounds").assertDoesNotExist()
        switches().assertCountEquals(0)
    }
}
