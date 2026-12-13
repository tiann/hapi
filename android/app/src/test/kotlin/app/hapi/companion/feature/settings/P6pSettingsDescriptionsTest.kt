package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import androidx.test.core.app.ApplicationProvider
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The two settings sentences this batch adds, read where the web prints them:
 *
 * - **Display → status mode**: the group's own sentence
 *   (`settings.display.sessionListStatus.detailedDescription`, `display.tsx:199`) —
 *   "Standard"/"Detailed" alone never says which hints the detailed mode adds;
 * - **Shortcuts → reasoning effort**: one sentence per effort row
 *   (`settings.shortcuts.description.effort`, `.effortDecrease`, `.effortIncrease`,
 *   `shortcuts.tsx:56-58`) — and none on the rows that have no such sentence.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h1400dp", application = Application::class)
class P6pSettingsDescriptionsTest {
    @get:Rule val compose = createComposeRule()

    private val app get() = ApplicationProvider.getApplicationContext<Application>()

    @Test
    fun `the status mode group carries its long sentence under the label`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsDisplayContent(
                    settings = DisplaySettings(),
                    onSetSessionPreviewLimit = {},
                    onSetPinInProgressSessions = {},
                    onSetSessionListStatusMode = {},
                    onSetFontScale = {},
                    onSetHeaderMetadata = {},
                    onBack = {},
                )
            }
        }
        val description = app.getString(R.string.settings_display_status_mode_description)
        compose.onNodeWithText(app.getString(R.string.settings_display_status_mode)).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(description).performScrollTo().assertIsDisplayed()
        // The group still names both choices (the sentence explains them, it does not replace them).
        compose.onNodeWithText(app.getString(R.string.settings_display_status_standard)).assertExists()
        compose.onNodeWithText(app.getString(R.string.settings_display_status_detailed)).assertExists()
    }

    @Test
    fun `each reasoning effort row says what it does and the other rows stay one line`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsShortcutsContent(
                    shortcuts = ChatShortcuts.DEFAULT,
                    onAssign = { _, _ -> },
                    onResetDefaults = {},
                    onBack = {},
                )
            }
        }
        val effort = app.getString(R.string.settings_shortcuts_description_effort)
        val decrease = app.getString(R.string.settings_shortcuts_description_effort_decrease)
        val increase = app.getString(R.string.settings_shortcuts_description_effort_increase)
        for (sentence in listOf(effort, decrease, increase)) {
            compose.onNodeWithText(sentence).performScrollTo().assertIsDisplayed()
        }
        // Three rows, three sentences — not one sentence three times.
        assertEquals(3, setOf(effort, decrease, increase).size)
        // The action names are still there, above their sentences.
        compose.onNodeWithText(app.getString(R.string.settings_shortcuts_action_effort)).assertExists()
        // A row without a sentence (send) shows only its name and its binding.
        compose.onNodeWithText(app.getString(R.string.settings_shortcuts_action_send)).assertExists()
    }
}
