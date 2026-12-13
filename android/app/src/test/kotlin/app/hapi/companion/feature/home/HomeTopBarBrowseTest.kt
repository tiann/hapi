package app.hapi.companion.feature.home

import androidx.compose.material3.Surface
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals

/**
 * The header's browse glyph (web `browse.nav`, the router's FolderOpenIcon):
 * the last of the row's buttons, opening the workspace directory browser —
 * and hidden until a route is given for it.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class HomeTopBarBrowseTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(onBrowse: (() -> Unit)?) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    HomeTopBar(
                        activeHubUrl = "https://alpha.example",
                        pairedHubs = listOf("https://alpha.example"),
                        hasActiveFilters = false,
                        searchExpanded = false,
                        searchQuery = "",
                        onOpenSearch = {},
                        onSearchQueryChange = {},
                        onCloseSearch = {},
                        onOpenFilters = {},
                        onSwitchHub = {},
                        onPairAnotherHub = {},
                        onOpenSettings = {},
                        onSignOut = {},
                        onBrowse = onBrowse,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the browse glyph is the web's last header button and opens the browser`() {
        var taps = 0
        mount(onBrowse = { taps += 1 })
        compose.onNodeWithContentDescription("Browse").performClick()
        assertEquals(1, taps)
    }

    @Test
    fun `without a browse route the row keeps its other buttons and no folder`() {
        mount(onBrowse = null)
        compose.onNodeWithContentDescription("Browse").assertDoesNotExist()
        // The row itself is untouched.
        compose.onNodeWithContentDescription("Search sessions").assertExists()
    }
}
