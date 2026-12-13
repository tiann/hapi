package app.hapi.companion.feature.home

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.sessions.SessionSearchMatchMode
import app.hapi.companion.feature.sessions.SessionSearchMode
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The search field's include/exclude control (web `renderSearchMatchMode`,
 * `SessionList.tsx:1197–1240`): the word of the mode in effect, opening the
 * two choices; metadata-only, because a content search asks the hub and has
 * nothing to exclude; and absent entirely while no handler is wired.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class HomeSearchMatchModeTest {
    @get:Rule val compose = createComposeRule()

    private fun show(
        searchMode: SessionSearchMode = SessionSearchMode.METADATA,
        matchMode: SessionSearchMatchMode = SessionSearchMatchMode.DEFAULT,
        onSearchMatchModeChange: ((SessionSearchMatchMode) -> Unit)? = { },
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = true,
                    searchQuery = "",
                    onOpenSearch = {},
                    onSearchQueryChange = {},
                    searchMode = searchMode,
                    onSearchModeChange = {},
                    searchMatchMode = matchMode,
                    onSearchMatchModeChange = onSearchMatchModeChange,
                    contentSearchAvailable = true,
                    onCloseSearch = {},
                    onOpenFilters = {},
                    onSwitchHub = {},
                    onPairAnotherHub = {},
                    onOpenSettings = null,
                    onSignOut = {},
                )
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the leading menu offers the default and the exclusion and reports the pick`() {
        val picked = mutableListOf<SessionSearchMatchMode>()
        show(onSearchMatchModeChange = { picked += it })
        val button = compose.onNodeWithTag("home-search-match-mode")
        button.assertIsDisplayed().assertIsNotSelected()

        button.performClick()
        compose.onNodeWithTag("home-search-match-default").assertIsSelected()
        compose.onNodeWithTag("home-search-match-exclude").performClick()
        assertEquals(listOf(SessionSearchMatchMode.EXCLUDE), picked)
    }

    @Test
    fun `an excluding query says so on the button`() {
        show(matchMode = SessionSearchMatchMode.EXCLUDE)
        compose.onNodeWithTag("home-search-match-mode").assertIsSelected()
    }

    @Test
    fun `the choice belongs to the metadata scope only`() {
        show(searchMode = SessionSearchMode.CONTENT)
        compose.onNodeWithTag("home-search-match-mode").assertDoesNotExist()
    }

    @Test
    fun `no handler no control`() {
        show(onSearchMatchModeChange = null)
        compose.onNodeWithTag("home-search-match-mode").assertDoesNotExist()
        // The scope endcap is still there: the field is the one it always was.
        compose.onNodeWithTag("home-search-scope").assertIsDisplayed()
    }

    @Test
    fun `the menu's state survives a recomposition so its pick lands`() {
        val mode = mutableStateOf(SessionSearchMatchMode.DEFAULT)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = true,
                    searchQuery = "deploy",
                    onOpenSearch = {},
                    onSearchQueryChange = {},
                    searchMode = SessionSearchMode.METADATA,
                    onSearchModeChange = {},
                    searchMatchMode = mode.value,
                    onSearchMatchModeChange = { mode.value = it },
                    contentSearchAvailable = true,
                    onCloseSearch = {},
                    onOpenFilters = {},
                    onSwitchHub = {},
                    onPairAnotherHub = {},
                    onOpenSettings = null,
                    onSignOut = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("home-search-match-mode").performClick()
        compose.onNodeWithTag("home-search-match-exclude").performClick()
        assertEquals(SessionSearchMatchMode.EXCLUDE, mode.value)
    }
}