package app.hapi.companion.feature.pairing

import android.app.Application
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.feature.settings.AppLanguage
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6b: the pairing landing offers the language switch the web's `LoginPrompt`
 * has — the only place it can live before a hub is paired, since Settings
 * needs a hub to open. The rows are the web's four locales in their own words;
 * selecting one hands [AppLanguage] to the caller, which commits it through
 * `LanguagePrefs` (the per-app locale chain MainActivity applies).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class PairingLanguageSwitcherTest {
    @get:Rule val compose = createComposeRule()

    private val app = ApplicationProvider.getApplicationContext<Application>()

    private fun show(language: AppLanguage, onSetLanguage: (AppLanguage) -> Unit) {
        compose.setContent {
            HapiTheme(darkTheme = false) {
                PairingScreen(
                    state = PairingUiState.Idle,
                    prefill = null,
                    notice = null,
                    language = language,
                    onSetLanguage = onSetLanguage,
                    onDismissNotice = {},
                    onScanQr = {},
                    onManualEntry = {},
                    onPasskeySignIn = {},
                    onPairPrefill = {},
                    onSwitchToPrefilledHub = {},
                    onDismissPrefill = {},
                    onDismissError = {},
                )
            }
        }
    }

    @Test
    fun `the switch sits on the landing and offers the web's four locales`() {
        show(AppLanguage.ENGLISH) {}

        compose.onNodeWithTag("pairing-language-switcher").assertIsDisplayed()
        // The current language, named in its own language, before the menu opens.
        compose.onNodeWithText("English").assertIsDisplayed()

        compose.onNodeWithTag("pairing-language-switcher").performClick()
        // The menu names itself with the one translated string of the block.
        compose.onNodeWithTag("pairing-language-title").assertIsDisplayed()
        compose.onNodeWithText(app.getString(R.string.settings_language)).assertIsDisplayed()
        for (language in listOf(AppLanguage.ENGLISH, AppLanguage.SIMPLIFIED_CHINESE, AppLanguage.RUSSIAN, AppLanguage.JAPANESE)) {
            compose.onNodeWithTag("pairing-language-${language.storageKey}").assertIsDisplayed()
        }
    }

    @Test
    fun `choosing another language reports it and closes the menu`() {
        val chosen = mutableListOf<AppLanguage>()
        show(AppLanguage.ENGLISH) { chosen += it }

        compose.onNodeWithTag("pairing-language-switcher").performClick()
        compose.onNodeWithTag("pairing-language-ja").performClick()

        assertEquals(listOf(AppLanguage.JAPANESE), chosen)
        compose.onNodeWithTag("pairing-language-ja").assertDoesNotExist()
    }

    @Test
    fun `the active language is the checked row and re-picking it commits nothing`() {
        var commits = 0
        show(AppLanguage.SIMPLIFIED_CHINESE) { commits++ }

        // The trigger already names the active language, in its own words.
        compose.onNodeWithText("简体中文").assertIsDisplayed()
        compose.onNodeWithTag("pairing-language-switcher").performClick()

        compose.onNodeWithTag("pairing-language-zh-CN").assertIsSelected()
        compose.onNodeWithTag("pairing-language-en").assertIsNotSelected()
        compose.onNodeWithTag("pairing-language-ru").assertIsNotSelected()

        // A second tap on the active row must not bump the generation (that would
        // recreate the activity for nothing).
        compose.onNodeWithTag("pairing-language-zh-CN").performClick()
        assertEquals(0, commits)
        compose.onNodeWithTag("pairing-language-zh-CN").assertDoesNotExist()
    }
}
