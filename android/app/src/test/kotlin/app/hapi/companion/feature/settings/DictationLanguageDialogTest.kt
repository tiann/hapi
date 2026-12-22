package app.hapi.companion.feature.settings

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The dictation language picker offers 41 rows (auto-detect + the web catalog)
 * through [ChoiceDialog], whose content scrolls inside a capped height. On a
 * phone-sized window the catalog overflows that cap, so the last languages
 * must stay reachable by scrolling — the regression the PR review asked for
 * (make the picker scrollable; scroll to and select the final language on a
 * small screen).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class DictationLanguageDialogTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `the final language is reachable by scrolling and selects on a small screen`() {
        val lastLanguage = DICTATION_LANGUAGES.last()
        assertEquals(41, DICTATION_LANGUAGES.size + 1, "auto-detect row + the catalog")
        var selected: String? = UNSET
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                DictationLanguageDialog(
                    selectedCode = null,
                    onSelect = { selected = it },
                    onDismiss = {},
                )
            }
        }

        // The dialog itself is on screen, and the list overflows: the last row
        // is composed but sits below the capped, scrollable content area.
        compose.onNodeWithText("Language").assertIsDisplayed()
        compose.onNodeWithText("Auto-detect").assertIsDisplayed()

        // performScrollTo requires the row to exist and to live inside a
        // scrollable container, so reaching it here is the regression check.
        compose.onNodeWithText(lastLanguage.label).performScrollTo().assertIsDisplayed()
        compose.onNodeWithText(lastLanguage.label).performClick()

        compose.runOnIdle { assertEquals(lastLanguage.code, selected) }
    }

    @Test
    fun `the stored language row is marked selected when the dialog opens`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                DictationLanguageDialog(
                    selectedCode = "ja-JP",
                    onSelect = {},
                    onDismiss = {},
                )
            }
        }

        compose.onNodeWithText(findDictationLanguage("ja-JP")!!.label)
            .performScrollTo()
            .assertIsDisplayed()
        compose.onNodeWithText("Japanese (日本語)").assertIsSelected()
    }

    private companion object {
        /** Sentinel distinguishing "nothing selected" from an auto-detect (null) pick. */
        const val UNSET = "__unset__"
    }
}
