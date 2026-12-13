package app.hapi.companion.feature.home

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.AnnotatedString
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The home search field's `query` comes back through `SessionListViewModel.uiState`
 * (`combine`), one or more frames after `onSearchQueryChange` fires. Typing while
 * the prop lags must keep every letter in order (regression: "expl" became "xple"),
 * and an external reset must still clear the field.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35])
class HomeSearchFieldTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `typing while the query prop lags keeps letters in order and external clear resets it`() {
        val prop = mutableStateOf("")
        val emitted = mutableListOf<String>()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                HomeTopBar(
                    activeHubUrl = "https://alpha.example",
                    pairedHubs = listOf("https://alpha.example"),
                    hasActiveFilters = false,
                    searchExpanded = true,
                    searchQuery = prop.value,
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

        // Type while `prop` is still "" (before the ViewModel's combine catches up),
        // then trickle stale emissions in behind the user's fingers.
        input.performTextInput("e")
        input.performTextInput("x")
        compose.runOnIdle { prop.value = "e" }
        input.performTextInput("p")
        input.performTextInput("l")
        compose.runOnIdle { prop.value = "ex" }
        input.performTextInput("o")
        compose.runOnIdle { prop.value = "explo" }

        input.assertTextEquals("explo")
        assertEquals(listOf("e", "ex", "exp", "expl", "explo"), emitted)

        // An external reset (not in pendingEmits) still clears the field (the placeholder reappears).
        compose.runOnIdle { prop.value = "" }
        compose.waitForIdle()
        input.assert(SemanticsMatcher.expectValue(SemanticsProperties.EditableText, AnnotatedString("")))
    }
}
