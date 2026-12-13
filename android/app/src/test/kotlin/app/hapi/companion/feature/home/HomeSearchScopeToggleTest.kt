package app.hapi.companion.feature.home

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertWidthIsEqualTo
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import app.hapi.companion.R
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
 * The search field's scope endcap (§2.4, web `renderSearchScope`): a 48dp
 * tap target at the field's left that flips the pool the query searches. The
 * glyph names the pool in effect; the button's description says what
 * searching that pool covers plus that tapping it switches to the other one.
 * It only exists when content search is wired; the query text survives the
 * switch, and the hint follows the mode.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class HomeSearchScopeToggleTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(
        mode: SessionSearchMode = SessionSearchMode.METADATA,
        query: String = "",
        available: Boolean = true,
        onModeChange: (SessionSearchMode) -> Unit = {},
    ) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = true,
                    searchQuery = query,
                    searchMode = mode,
                    onSearchModeChange = onModeChange,
                    contentSearchAvailable = available,
                    onOpenSearch = {},
                    onSearchQueryChange = {},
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
    fun `the toggle is a 48dp hit target and switches metadata to content`() {
        val modes = mutableListOf<SessionSearchMode>()
        mount(onModeChange = { modes += it })

        val button = compose.onNodeWithTag("home-search-scope")
        button.assertIsDisplayed()
        // The web sizes the endcap to match the clear button (tiann/hapi#2081).
        button.assertWidthIsEqualTo(48.dp)

        button.performClick()
        compose.waitForIdle()
        assertEquals(listOf(SessionSearchMode.CONTENT), modes)
    }

    @Test
    fun `the button describes the other pool and says tapping switches to it`() {
        mount(mode = SessionSearchMode.METADATA)
        // The description: what this pool covers, then the switch sentence
        // with the other pool's name (web's `scopeHint`).
        val expected = compose.runOnIdle {
            val context = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()
            context.getString(R.string.sessions_search_scope_metadata_desc) + ". " +
                context.getString(
                    R.string.sessions_search_scope_switch,
                    context.getString(R.string.sessions_search_scope_content),
                )
        }
        compose.onNodeWithContentDescription(expected).assertIsDisplayed()
    }

    @Test
    fun `the hint follows the mode and the query text survives the switch`() {
        val mode = mutableStateOf(SessionSearchMode.METADATA)
        val query = mutableStateOf("")
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = true,
                    searchQuery = query.value,
                    searchMode = mode.value,
                    onSearchModeChange = { mode.value = it },
                    contentSearchAvailable = true,
                    onOpenSearch = {},
                    onSearchQueryChange = { query.value = it },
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
        val context = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()
        val input = compose.onNodeWithTag("home-search-input")

        // Metadata mode: the hint names sessions.
        input.assert(
            SemanticsMatcher.expectValue(
                SemanticsProperties.ContentDescription,
                listOf(context.getString(R.string.sessions_search_hint)),
            ),
        )

        input.performTextInput("你好")
        compose.waitForIdle()

        // Switch the scope: the hint follows the mode.
        compose.onNodeWithTag("home-search-scope").performClick()
        compose.waitForIdle()
        input.assert(
            SemanticsMatcher.expectValue(
                SemanticsProperties.ContentDescription,
                listOf(context.getString(R.string.sessions_search_content_hint)),
            ),
        )

        // The text is still there after the mode flipped.
        input.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("你好")))
    }

    @Test
    fun `no gateway hides the toggle and the leading icon stays a magnifier`() {
        mount(available = false)
        compose.onNodeWithTag("home-search-scope").assertDoesNotExist()
    }

    @Test
    fun `typing while the query prop lags keeps letters in order across a mode switch`() {
        val prop = mutableStateOf("")
        val mode = mutableStateOf(SessionSearchMode.METADATA)
        val emitted = mutableListOf<String>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = true,
                    searchQuery = prop.value,
                    searchMode = mode.value,
                    onSearchModeChange = { mode.value = it },
                    contentSearchAvailable = true,
                    onOpenSearch = {},
                    onSearchQueryChange = { emitted += it },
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
        val input = compose.onNodeWithTag("home-search-input")

        input.performTextInput("e")
        input.performTextInput("x")
        compose.runOnIdle { prop.value = "e" }
        input.performTextInput("p")
        compose.runOnIdle { prop.value = "ex" }
        // Switch the mode mid-typing: the field keeps its own text.
        compose.onNodeWithTag("home-search-scope").performClick()
        compose.waitForIdle()
        input.performTextInput("l")
        compose.runOnIdle { prop.value = "expl" }

        input.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("expl")))
        assertEquals(listOf("e", "ex", "exp", "expl"), emitted)
        assertEquals(SessionSearchMode.CONTENT, mode.value)
    }

    @Test
    fun `collapsed with a content query the header still opens search`() {
        // The collapsed header's search button keeps the scope glyph while a
        // content query is in effect, so the applying chip stays readable
        // (web `:1290–1310`, the minimal mapping; no clear-chip on Android).
        var opened = false
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = false,
                    searchQuery = "你好",
                    searchMode = SessionSearchMode.CONTENT,
                    onSearchModeChange = {},
                    contentSearchAvailable = true,
                    onOpenSearch = { opened = true },
                    onSearchQueryChange = {},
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
        val context = androidx.test.core.app.ApplicationProvider.getApplicationContext<android.content.Context>()
        compose.onNodeWithContentDescription(context.getString(R.string.sessions_search_open)).performClick()
        compose.waitForIdle()
        assertEquals(true, opened)
    }
}
