package app.hapi.companion.feature.chat.composer

import androidx.compose.material3.Surface
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.feature.chat.ComposerUiState
import app.hapi.companion.feature.chat.LocalChatSettings
import app.hapi.companion.feature.settings.ChatSettings
import app.hapi.companion.feature.settings.ComposerToolbarGroup
import app.hapi.companion.feature.settings.ComposerToolbarItemId
import app.hapi.companion.feature.settings.ComposerToolbarLayout
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The composer toolbar actions P6r made placeable (web `ComposerButtons.tsx`'s
 * `model`, `fast`, `effort` and `voiceMic` slots): each draws only where it has
 * something to do — the settings sheet's own model and effort lists, a fast
 * tier this flavor has, a voice session that is connected — and each leads
 * where the web's does.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ComposerToolbarActionsTest {
    @get:Rule val compose = createComposeRule()

    private class Recorder {
        var settings = 0
        var model = 0
        var effort = 0
        var fast = 0
        var voice = 0
    }

    private var layout by mutableStateOf(ComposerToolbarLayout.DEFAULT)
    private var modelLabel by mutableStateOf<String?>(null)
    private var effortLabel by mutableStateOf<String?>(null)
    private var fastEnabled by mutableStateOf(false)
    private var fastWired by mutableStateOf(true)
    private var voiceMuted by mutableStateOf<Boolean?>(null)
    private val recorder = Recorder()
    private var mounted = false

    /** Places [items] in the row (from the hidden tools) and hands the composer its values under one mount. */
    private fun mount(
        items: List<ComposerToolbarItemId>,
        model: String? = "glm-5.4",
        effort: String? = "High",
        fastOn: Boolean = false,
        fastWired: Boolean = true,
        voice: Boolean? = null,
    ): Recorder {
        layout = ComposerToolbarLayout.DEFAULT
            .copy(hidden = ComposerToolbarLayout.DEFAULT_HIDDEN.filterNot { it in items })
            .let { base -> items.fold(base) { acc, item -> acc.moveItem(item, ComposerToolbarGroup.LEFT) } }
        modelLabel = model
        effortLabel = effort
        fastEnabled = fastOn
        this.fastWired = fastWired
        voiceMuted = voice
        if (!mounted) {
            mounted = true
            compose.setContent {
                HapiTheme {
                    CompositionLocalProvider(LocalChatSettings provides ChatSettings(composerToolbarLayout = layout)) {
                        Surface {
                            ChatComposer(
                                state = ComposerUiState(text = "", isSending = false, canSteer = false),
                                onTextChange = {},
                                onSend = {},
                                onSendSteer = {},
                                onAbort = {},
                                onAddAttachment = {},
                                onOpenSettings = { recorder.settings += 1 },
                                modelValueLabel = modelLabel,
                                onModelValueClick = if (modelLabel != null) {
                                    { recorder.model += 1 }
                                } else {
                                    null
                                },
                                effortValueLabel = effortLabel,
                                onEffortValueClick = if (effortLabel != null) {
                                    { recorder.effort += 1 }
                                } else {
                                    null
                                },
                                fastModeEnabled = fastEnabled,
                                onFastModeToggle = if (fastWired) {
                                    { recorder.fast += 1 }
                                } else {
                                    null
                                },
                                voiceMicMuted = voiceMuted,
                                onVoiceMicToggle = if (voiceMuted != null) {
                                    { recorder.voice += 1 }
                                } else {
                                    null
                                },
                            )
                        }
                    }
                }
            }
        }
        compose.waitForIdle()
        return recorder
    }

    private fun placed() = listOf(
        ComposerToolbarItemId.MODEL,
        ComposerToolbarItemId.FAST,
        ComposerToolbarItemId.EFFORT,
        ComposerToolbarItemId.VOICE_MIC,
    )

    private fun tag(id: String) = compose.onNodeWithTag(id, useUnmergedTree = true)

    @Test
    fun `placed in the row, the model and the effort say the session's values and lead into the sheet`() {
        // The strip scrolls once an operator places more than fits, so each action is checked where it can be
        // seen: two pills beside the row's own buttons sit well inside a 412dp card.
        val recorder = mount(listOf(ComposerToolbarItemId.MODEL, ComposerToolbarItemId.EFFORT))

        tag("composer-model").assertIsDisplayed()
        compose.onNodeWithText("glm-5.4").assertIsDisplayed()
        tag("composer-effort").assertIsDisplayed()
        compose.onNodeWithText("High").assertIsDisplayed()

        tag("composer-model").performClick()
        tag("composer-effort").performClick()
        compose.waitForIdle()
        assertEquals(1, recorder.model)
        assertEquals(1, recorder.effort)
        assertEquals(0, recorder.settings, "the pills are their own entries, not the gear")
    }

    @Test
    fun `the fast switch says it is on and toggles on a tap`() {
        val recorder = mount(listOf(ComposerToolbarItemId.FAST), fastOn = true)

        tag("composer-fast").assertIsDisplayed().assertIsSelected()
        compose.onNodeWithText("Fast").assertIsDisplayed()
        tag("composer-fast").performClick()
        compose.waitForIdle()
        assertEquals(1, recorder.fast)
    }

    @Test
    fun `the voice microphone speaks mute and unmute`() {
        val recorder = mount(listOf(ComposerToolbarItemId.VOICE_MIC), voice = true)
        tag("composer-voice-mic").assertIsDisplayed()
        compose.onNodeWithContentDescription("Unmute").assertIsDisplayed()
        tag("composer-voice-mic").performClick()
        compose.waitForIdle()
        assertEquals(1, recorder.voice)
    }

    @Test
    fun `a voice session that is not muted says so`() {
        mount(listOf(ComposerToolbarItemId.VOICE_MIC), voice = false)
        compose.onNodeWithContentDescription("Mute").assertIsDisplayed()
    }

    @Test
    fun `a voice microphone with no connected session draws nothing`() {
        mount(listOf(ComposerToolbarItemId.VOICE_MIC), voice = null)
        tag("composer-voice-mic").assertDoesNotExist()
    }

    @Test
    fun `an action with nothing to do draws nothing at all`() {
        // No model list, no effort section, no fast tier, no voice session: the slots are empty, so the row
        // is the one it always was — the web's slots draw nothing for a null value either.
        mount(placed(), model = null, effort = null, fastWired = false, voice = null)
        tag("composer-model").assertDoesNotExist()
        tag("composer-effort").assertDoesNotExist()
        tag("composer-fast").assertDoesNotExist()
        tag("composer-voice-mic").assertDoesNotExist()
        // The row's own buttons are still there.
        tag("composer-attach").assertIsDisplayed()
        tag("composer-settings").assertIsDisplayed()
    }

    @Test
    fun `a row too narrow for everything scrolls rather than losing its last action`() {
        // All four at once are wider than a 412dp card: the strip scrolls (web `overflow-x-auto`), so the last
        // of them is still reachable instead of being squeezed to nothing at the card's edge.
        mount(placed(), voice = true)
        tag("composer-model").performScrollTo().assertIsDisplayed()
        tag("composer-voice-mic").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun `the shipped layout keeps the four out of the row`() {
        mount(items = emptyList(), voice = true)
        tag("composer-model").assertDoesNotExist()
        tag("composer-fast").assertDoesNotExist()
        tag("composer-effort").assertDoesNotExist()
        tag("composer-voice-mic").assertDoesNotExist()
    }
}
