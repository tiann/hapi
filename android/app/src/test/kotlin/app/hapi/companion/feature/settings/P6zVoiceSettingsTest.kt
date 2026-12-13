package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.material3.Surface
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.VoiceInfo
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
 * P6z D — the voice page says what its options do, and its preview button never
 * disappears.
 *
 * Two sentences the web prints and the phone did not: what "Greet me"/"Brief
 * me" make the assistant do on connect, and what each response length means.
 * And the preview button: every row draws it, and a row that cannot play one
 * shows it **disabled** with the reason — `elevenlabsOnly` when the backend is
 * not ElevenLabs at all, `unavailable` when it is and the voice has no URL —
 * instead of silently losing the button (web `voice-voices.tsx`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h1400dp")
class P6zVoiceSettingsTest {

    @get:Rule
    val compose = createComposeRule()

    private val app get() = ApplicationProvider.getApplicationContext<Application>()

    private fun mountMain(
        state: VoiceSettingsUiState = VoiceSettingsUiState(
            settings = VoiceSettings(voiceMode = VoiceInputMode.ASSISTANT),
            isOwner = true,
            backendsLoaded = true,
            configuredBackends = listOf("gemini-live"),
            effectiveBackend = "gemini-live",
        ),
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceContent(
                    state = state,
                    onSetVoiceMode = {},
                    onSetBackend = {},
                    onSetDictationProvider = {},
                    onSetTranscriptionMode = {},
                    onSetLanguage = {},
                    onSetProactiveOpening = {},
                    onSetResponseLength = {},
                    onSaveCredential = { _, _ -> },
                    onClearCredential = {},
                    onSaveOpenAiCompatible = { _, _, _ -> },
                    onSaveMaxDuration = {},
                    onOpenVoices = {},
                    onOpenAdvanced = {},
                    onBack = {},
                )
            }
        }
    }

    @Test
    fun `the opening choices say what the assistant does on connect`() {
        mountMain()
        compose.onNodeWithText(app.getString(R.string.settings_voice_opening_greet)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_voice_opening_greet_description))
            .performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_voice_opening_brief)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_voice_opening_brief_description))
            .performScrollTo().assertIsDisplayed()
        // Two options, two different sentences — not one sentence twice.
        assertEquals(
            2,
            setOf(
                app.getString(R.string.settings_voice_opening_greet_description),
                app.getString(R.string.settings_voice_opening_brief_description),
            ).size,
        )
    }

    @Test
    fun `each response length carries its own sentence`() {
        mountMain()
        val sentences = listOf(
            R.string.settings_voice_length_brief_description,
            R.string.settings_voice_length_balanced_description,
            R.string.settings_voice_length_detailed_description,
        ).map(app::getString)
        for (sentence in sentences) {
            compose.onNodeWithText(sentence).performScrollTo().assertIsDisplayed()
        }
        assertEquals(3, sentences.toSet().size, "three lengths, three sentences")
        // Balanced is the default and says so, as on the web.
        assertTrue(
            compose.onNodeWithText(sentences[1]).getUnclippedBoundsInRoot().let { it.bottom - it.top }.value > 0f,
            "the default's sentence is drawn, not hidden",
        )
    }

    @Test
    fun `the preview button is drawn on every voice and says why it is off`() {
        val state = VoiceSettingsUiState(
            settings = VoiceSettings(voiceMode = VoiceInputMode.ASSISTANT),
            effectiveBackend = "gemini-live",
            voices = listOf(VoiceInfo(id = "Puck", name = "Puck")),
        )
        var toggled: VoiceInfo? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsVoiceVoicesContent(
                    state = state,
                    onSelectVoice = {},
                    onTogglePreview = { toggled = it },
                    onBack = {},
                )
            }
        }
        val play = app.getString(R.string.settings_voice_preview_play)
        // Both rows — "Default" and the voice — carry the button (the web does
        // the same for a voice; a phone that dropped it read as "no preview").
        assertEquals(
            2,
            compose.onAllNodesWithText(play).fetchSemanticsNodes().size,
            "the default row and the voice row",
        )
        val button = compose.onAllNodesWithText(play).onFirst()
        button.performScrollTo().assertIsNotEnabled()
        button.performClick()
        assertEquals(null, toggled, "a disabled button plays nothing")

        // The reason: this backend cannot preview at all.
        compose.onNodeWithTag("voice-preview-reason", useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_voice_preview_elevenlabs_only)).assertIsDisplayed()
    }

    @Test
    fun `the reason follows the backend as on the web`() {
        assertEquals(
            R.string.settings_voice_preview_elevenlabs_only,
            voicePreviewUnavailableReasonRes("gemini-live"),
        )
        assertEquals(R.string.settings_voice_preview_unavailable, voicePreviewUnavailableReasonRes("elevenlabs"))
        assertEquals(R.string.settings_voice_preview_elevenlabs_only, voicePreviewUnavailableReasonRes(null))
    }

    @Test
    fun `an ElevenLabs voice without a URL shows the disabled button and its reason`() {
        // The elevenlabs voices screen is a read-only note (no WebRTC), so the
        // `unavailable` branch is pinned on the row itself — the same row the
        // screen draws.
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    VoiceChoiceRow(
                        name = "Sarah",
                        description = null,
                        selected = false,
                        canPreview = false,
                        previewReason = app.getString(R.string.settings_voice_preview_unavailable),
                        playing = false,
                        onSelect = {},
                        onPreview = {},
                    )
                }
            }
        }
        val play = compose.onNodeWithText(app.getString(R.string.settings_voice_preview_play))
        play.assertIsDisplayed().assertIsNotEnabled()
        // TalkBack hears the name and the state — the reason, not a mute button.
        val state = play.fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription)
        assertEquals(app.getString(R.string.settings_voice_preview_unavailable), state)
    }

    @Test
    fun `a playable voice keeps the button enabled`() {
        assertTrue(voicePreviewAvailable("elevenlabs", "https://example.test/v1.mp3"))
        assertFalse(voicePreviewAvailable("elevenlabs", ""))
        assertFalse(voicePreviewAvailable("elevenlabs", null))
        assertFalse(voicePreviewAvailable("gemini-live", "https://example.test/v1.mp3"))

        var played: String? = null
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    VoiceChoiceRow(
                        name = "Sarah",
                        description = null,
                        selected = true,
                        canPreview = true,
                        previewReason = null,
                        playing = false,
                        onSelect = {},
                        onPreview = { played = "Sarah" },
                    )
                }
            }
        }
        compose.onNodeWithText(app.getString(R.string.settings_voice_preview_play))
            .assertIsDisplayed()
            .assertIsEnabled()
            .performClick()
        assertEquals("Sarah", played)
    }
}