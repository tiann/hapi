package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Chat → tool cards (web `ToolCardDisplayModePreview`): the sample under the
 * three modes that redraws the moment another one is chosen, and Chat →
 * colors (web `ChatSurfaceColorControl`): the custom-hex line with the shared
 * picker, writing `custom:#rrggbb` as the web stores it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class ChatSettingsPreviewTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun mount(
        settings: ChatSettings,
        onSelectMode: (ToolCardDisplayMode) -> Unit = {},
        onSetToolGroupBackground: (ChatSurfaceColor) -> Unit = {},
    ) {
        val current = mutableStateOf(settings)
        compose.setContent {
            HapiTheme(darkTheme = false) {
                SettingsChatContent(
                    settings = current.value,
                    onSetEnterBehavior = {},
                    onSetReasoningCollapsed = {},
                    onSetToolCardsCollapsed = {},
                    onSetToolGroupBackground = onSetToolGroupBackground,
                    onSetUserMessageBackground = {},
                    onSetConciseView = {},
                    onBack = {},
                    onSetToolCardDisplayMode = {
                        current.value = current.value.copy(toolCardDisplayMode = it)
                        onSelectMode(it)
                    },
                )
            }
        }
    }

    @Test
    fun `each mode shows its sentence and a sample of what a finished call looks like`() {
        mount(ChatSettings(toolCardDisplayMode = ToolCardDisplayMode.GROUPED))
        compose.onNodeWithTag("tool-card-display-preview").performScrollTo()
        compose.onNodeWithText(app.getString(R.string.settings_chat_tool_card_display_preview)).assertIsDisplayed()
        compose.onNodeWithTag("tool-card-display-preview-description")
            .assertTextEquals(app.getString(R.string.settings_chat_tool_card_display_preview_grouped))
        // Grouped: the two edits in one card — its title, "Actions 2", "2 files".
        compose.onNodeWithTag("tool-card-display-preview-grouped").assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.chat_group_edit_files)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.chat_group_mobile_tool_count, 2)).assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.chat_group_badge_files, 2)).assertIsDisplayed()
        compose.onNodeWithTag("tool-card-display-preview-compact").assertDoesNotExist()
        compose.onNodeWithTag("tool-card-display-preview-detailed").assertDoesNotExist()

        compose.onNodeWithText(app.getString(R.string.settings_chat_tool_card_display_compact)).performScrollTo().performClick()
        // Compact: one card per call, the command only — no output anywhere.
        compose.onNodeWithTag("tool-card-display-preview-grouped").assertDoesNotExist()
        compose.onNodeWithText("$ ${PREVIEW_TERMINAL_COMMAND}").assertIsDisplayed()
        compose.onNodeWithText("$ ${PREVIEW_GIT_COMMAND}").assertIsDisplayed()
        compose.onNodeWithTag("tool-card-display-preview-output").assertDoesNotExist()
        compose.onNodeWithTag("tool-card-display-preview-description")
            .assertTextEquals(app.getString(R.string.settings_chat_tool_card_display_preview_compact))

        compose.onNodeWithText(app.getString(R.string.settings_chat_tool_card_display_detailed)).performScrollTo().performClick()
        // Detailed: one card per call with a peek at the output.
        compose.onNodeWithText("$ ${PREVIEW_GIT_COMMAND}").assertDoesNotExist()
        compose.onNodeWithTag("tool-card-display-preview-detailed").assertIsDisplayed()
        compose.onNodeWithTag("tool-card-display-preview-output").assertIsDisplayed()
        compose.onNodeWithText(PREVIEW_TERMINAL_OUTPUT).assertIsDisplayed()
        compose.onNodeWithTag("tool-card-display-preview-description")
            .assertTextEquals(app.getString(R.string.settings_chat_tool_card_display_preview_detailed))
    }

    @Test
    fun `choosing a mode in the preview redraws it at once and reports the choice`() {
        val chosen = mutableListOf<ToolCardDisplayMode>()
        mount(ChatSettings(toolCardDisplayMode = ToolCardDisplayMode.DETAILED), onSelectMode = { chosen += it })
        compose.onNodeWithTag("tool-card-display-preview").performScrollTo()
        compose.onNodeWithTag("tool-card-display-preview-detailed").assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_chat_tool_card_display_detailed)).assertIsSelected()
        compose.onNodeWithText(app.getString(R.string.settings_chat_tool_card_display_grouped)).performScrollTo().performClick()
        compose.runOnIdle { assertEquals(listOf(ToolCardDisplayMode.GROUPED), chosen) }
    }

    @Test
    fun `a custom color is a line under the presets that opens the shared hex picker`() {
        val picked = mutableListOf<ChatSurfaceColor>()
        mount(ChatSettings(), onSetToolGroupBackground = { picked += it })
        val line = compose.onAllNodesWithTag("chat-surface-custom").onFirst()
        line.performScrollTo().assertIsDisplayed()
        // Untouched: no hex of its own yet, and the default preset stays chosen.
        compose.onNodeWithText("#F2F4F6").assertDoesNotExist()
        compose.onAllNodesWithText(app.getString(R.string.settings_chat_surface_default)).onFirst().assertIsSelected()

        line.performClick()
        // Web `getChatSurfaceColorPickerValue`: the default picker color for an untouched custom choice.
        val hex = compose.onNodeWithTag("theme-color-hex-input", useUnmergedTree = true)
        hex.assertTextEquals("#f2f4f6")
        hex.performTextReplacement("#12ABEF")
        compose.onNodeWithTag("theme-color-save").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(listOf(ChatSurfaceColor.custom("#12abef")), picked) }
        compose.onNodeWithTag("theme-color-save").assertDoesNotExist()
    }

    @Test
    fun `a stored custom color lights no preset, shows its hex, and reopens the picker on it`() {
        val custom = ChatSurfaceColor.custom("#ff8800")!!
        mount(ChatSettings(toolGroupBackground = custom))
        compose.onAllNodesWithTag("chat-surface-custom").onFirst().performScrollTo()
        compose.onNodeWithText("#FF8800").assertIsDisplayed()
        compose.onAllNodesWithText(app.getString(R.string.settings_chat_surface_default)).onFirst().assertIsNotSelected()
        compose.onAllNodesWithText(app.getString(R.string.settings_chat_surface_soft_blue)).onFirst().assertIsNotSelected()

        compose.onAllNodesWithTag("chat-surface-custom").onFirst().performClick()
        val hex = compose.onNodeWithTag("theme-color-hex-input", useUnmergedTree = true)
        hex.assertTextEquals("#ff8800")
        hex.performTextReplacement("not a hex")
        compose.onNodeWithTag("theme-color-save").assertIsNotEnabled()
    }
}
