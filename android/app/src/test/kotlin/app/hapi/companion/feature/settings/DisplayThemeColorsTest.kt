package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performTextReplacement
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.companion.ui.theme.ThemeColor
import app.hapi.companion.ui.theme.ThemeColorAppearance
import app.hapi.companion.ui.theme.ThemeColorKey
import app.hapi.companion.ui.theme.ThemeColors
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class DisplayThemeColorsTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `display exposes all seven pickers, custom badge, and both resets`() {
        val light = ThemeColorAppearance.LIGHT
        val dark = ThemeColorAppearance.DARK
        val appearance = mutableStateOf(light)
        val darkBubble = mapOf(ThemeColorKey.USER_BUBBLE to ThemeColor.fromRgb(0x6789ab))
        val groups = mutableStateOf(mapOf(dark to darkBubble))

        compose.setContent {
            val active = appearance.value
            HapiTheme(darkTheme = active != light) {
                SettingsDisplayContent(
                    settings = DisplaySettings(),
                    onSetSessionPreviewLimit = {},
                    onSetPinInProgressSessions = {},
                    onSetSessionListStatusMode = {},
                    onSetFontScale = {},
                    onSetHeaderMetadata = {},
                    onBack = {},
                    appearanceColors = {
                        val current = groups.value[active].orEmpty()
                        SettingsThemeColors(
                            colors = ThemeColors(active, current),
                            onSetColor = { key, color -> groups.value = groups.value + (active to (current + (key to color))) },
                            onResetColor = { key -> groups.value = groups.value + (active to (current - key)) },
                            onResetAll = { groups.value = groups.value - active },
                        )
                    },
                )
            }
        }

        compose.onNodeWithText("Customize").assertExists()
        compose.onNodeWithTag("theme-colors-toggle").performClick()
        for (key in ThemeColorKey.entries) {
            compose.onNodeWithTag("theme-color-${key.storageKey}").assertExists()
        }
        compose.onNodeWithTag("theme-color-background").performScrollTo().performClick()
        val hex = compose.onNodeWithTag("theme-color-hex-input", useUnmergedTree = true)
        val save = compose.onNodeWithTag("theme-color-save")
        hex.performTextReplacement("#XYZ")
        save.assertIsNotEnabled()
        hex.performTextReplacement("#AA1234")
        compose.onNodeWithContentDescription("R").performSemanticsAction(SemanticsActions.SetProgress) { it(32f) }
        save.performClick()
        compose.runOnIdle {
            assertEquals("#201234", groups.value[light]?.get(ThemeColorKey.BACKGROUND)?.hex)
        }
        compose.onNodeWithText("customized").assertExists()
        compose.onNodeWithText("Reset all").assertExists()
        compose.onNodeWithTag("theme-color-reset-background").performScrollTo().performClick()
        compose.onNodeWithTag("theme-color-reset-background").assertDoesNotExist()
        compose.onNodeWithTag("theme-colors-reset-all").assertDoesNotExist()

        // Switching appearance while the dialog is open discards the old draft.
        compose.onNodeWithTag("theme-color-background").performScrollTo().performClick()
        compose.runOnIdle { appearance.value = dark }
        compose.onNodeWithTag("theme-color-save").assertDoesNotExist()
        compose.onNodeWithText("customized").assertExists()
        compose.onNodeWithTag("theme-color-reset-userBubble").assertExists()
        compose.onNodeWithTag("theme-colors-reset-all").performScrollTo().performClick()
        compose.onNodeWithText("Customize").assertExists()
        compose.runOnIdle { assertEquals(mapOf(light to emptyMap()), groups.value) }
    }
}
