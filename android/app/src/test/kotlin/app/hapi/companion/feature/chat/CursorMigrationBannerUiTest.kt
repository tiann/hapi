package app.hapi.companion.feature.chat

import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The banner's two surfaces: the transcript's status vocabulary (neutral
 * spinner while running, the Material Symbols error glyph for the
 * manual-review state) — never a text character standing in for an icon.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class CursorMigrationBannerUiTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `upgrading banner shows the neutral spinner`() {
        setContent(CursorMigrationBannerState.InProgress)

        compose.onNodeWithText("Upgrading Cursor session").assertExists()
        compose.onNodeWithTag("cursor-migration-progress").assertExists()
        compose.onNodeWithTag("cursor-migration-error").assertDoesNotExist()
    }

    @Test
    fun `ambiguous banner shows the error glyph`() {
        setContent(CursorMigrationBannerState.Ambiguous)

        compose.onNodeWithText("Cursor session upgrade needs manual review").assertExists()
        compose.onNodeWithTag("cursor-migration-error").assertExists()
        compose.onNodeWithTag("cursor-migration-progress").assertDoesNotExist()
    }

    private fun setContent(state: CursorMigrationBannerState) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) { CursorMigrationBanner(state = state) }
        }
        compose.waitForIdle()
    }
}
