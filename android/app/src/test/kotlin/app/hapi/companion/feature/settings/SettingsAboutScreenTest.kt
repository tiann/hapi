package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.R
import app.hapi.companion.Routes
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class SettingsAboutScreenTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `phone catalog opens the internal About page with versions and backup actions`() {
        var exports = 0
        var imports = 0
        compose.setContent {
            HapiTheme(darkTheme = false) {
                var category by remember { mutableStateOf<String?>(null) }
                if (category == Routes.SETTINGS_ABOUT) {
                    SettingsAboutContent(
                        onBack = { category = null },
                        onExportBackup = { exports++ },
                        onImportBackup = { imports++ },
                        error = R.string.settings_about_backup_import_error,
                    )
                } else {
                    SettingsHubContent(SettingsHubCatalog.visibleEntries(SettingsHubState(false)), { category = it }, onBack = {})
                }
            }
        }
        compose.onNodeWithTag("settings-wide-categories").assertDoesNotExist()
        compose.onNodeWithTag("settings-category:${Routes.SETTINGS_ABOUT}").performScrollTo().performClick()
        compose.onNodeWithText("App version").assertIsDisplayed()
        compose.onNodeWithText("Protocol version").assertIsDisplayed()
        compose.onNodeWithTag("settings-about-website").assertIsDisplayed()
        compose.onNodeWithTag("settings-backup-export").performScrollTo().performClick()
        compose.onNodeWithTag("settings-backup-import").performScrollTo().performClick()
        compose.onNodeWithTag("settings-backup-import-error").performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("This file is not a HAPI settings export.").assertIsDisplayed()
        compose.runOnIdle {
            assertEquals(1, exports)
            assertEquals(1, imports)
        }
    }

    @Test
    @Config(qualifiers = "en-rUS-w1024dp-h530dp")
    fun `wide rail stays in place while detail scrolls and highlights the selected category`() {
        compose.setContent {
            HapiTheme(darkTheme = false) {
                var selected by remember { mutableStateOf(Routes.SETTINGS_DISPLAY) }
                SettingsWideLayout(
                    entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = false)),
                    selectedRoute = selected,
                    onOpenCategory = { selected = it },
                    onBack = {},
                ) {
                    if (selected == Routes.SETTINGS_ABOUT) {
                        SettingsAboutContent(onBack = {}, onExportBackup = {}, onImportBackup = {})
                    } else {
                        SettingsPage(title = "Display settings", onBack = {}) {
                            repeat(35) { Text("Test setting $it", modifier = Modifier.testTag("setting-$it")) }
                        }
                    }
                }
            }
        }
        val rail = compose.onNodeWithTag("settings-wide-categories")
        val detail = compose.onNodeWithTag("settings-wide-detail")
        val display = compose.onNodeWithTag("settings-category:${Routes.SETTINGS_DISPLAY}")
        display.assertIsSelected().assertIsDisplayed()
        val rowBefore = display.getBoundsInRoot()
        assertTrue(rail.getBoundsInRoot().right < detail.getBoundsInRoot().left)
        compose.onNodeWithTag("setting-34").performScrollTo().assertIsDisplayed()
        assertEquals(rowBefore, display.getBoundsInRoot())
        assertEquals(1, compose.onAllNodes(androidx.compose.ui.test.hasTestTag("settings-header")).fetchSemanticsNodes().size)

        compose.onNodeWithTag("settings-category:${Routes.SETTINGS_ABOUT}").performScrollTo().performClick().assertIsSelected()
        compose.onNodeWithTag("settings-about-website").assertIsDisplayed()
        compose.onNodeWithTag("settings-category:${Routes.SETTINGS_USAGE}").assertDoesNotExist()
    }
}
