package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.components.HapiPageHeader
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6h — a page's title is a heading, so a reader can jump to the top of a page
 * instead of walking its controls.
 *
 * The settings pages draw their title twice over: the header's ([HapiPageHeader],
 * `routes/settings/layout.tsx`'s `h1`) on a phone, the column's own first line in
 * the wide hub, which has no per-page header. Both are headings, and either way
 * the page carries exactly one title.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class PageTitleHeadingTest {

    @get:Rule val compose = createComposeRule()

    private fun heading() = SemanticsMatcher.expectValue(SemanticsProperties.Heading, Unit)

    @Test
    fun `a page header's title is a heading`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HapiPageHeader(title = "Display", onBack = {})
            }
        }

        compose.onNodeWithText("Display").assert(heading())
    }

    @Test
    fun `a settings page reads its title as a heading on a phone`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsPage(title = "Display", onBack = {}) {
                    SettingsDescription("How sessions look.")
                }
            }
        }

        compose.onNodeWithText("Display").assert(heading())
    }

    @Test
    fun `a settings page reads its title as a heading in the wide hub too`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                CompositionLocalProvider(LocalWideSettings provides true) {
                    SettingsPage(title = "Display", onBack = null) {
                        SettingsDescription("How sessions look.")
                    }
                }
            }
        }

        compose.onNodeWithText("Display").assert(heading())
    }
}
