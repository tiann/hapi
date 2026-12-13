package app.hapi.companion.feature.home

import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.sessions.FueFeature
import app.hapi.companion.feature.sessions.FueStatus
import app.hapi.companion.feature.sessions.SessionListUiState
import app.hapi.companion.feature.sessions.status
import app.hapi.companion.feature.sessions.SessionViewMenu
import app.hapi.companion.ui.components.FueCalloutTexts
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.SessionListOrder
import app.hapi.protocol.wire.SessionListSort
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The session list's two first-sighting badges (web `useFue` /
 * `Fue.tsx`): the sort & filter button and the search scope endcap carry a
 * pulsing amber dot until they are first used; using one shows its one
 * explainer, which the operator dismisses with "Got it" — after which neither
 * the dot nor the explainer comes back, and the "filters are on" dot keeps the
 * corner it owns.
 *
 * The host wiring is the same shape `HomeScreen` uses: the acknowledged set and
 * the engaged feature are state here, exactly as the store and the last tap are
 * there.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class HomeTopBarFueTest {
    @get:Rule val compose = createComposeRule()

    private var acknowledged by mutableStateOf(emptySet<FueFeature>())
    private var engaging by mutableStateOf<FueFeature?>(null)
    private var filtersOpen = 0
    private var scopes = 0

    private fun mount(hasActiveFilters: Boolean = false, searchExpanded: Boolean = false) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                        HomeTopBar(
                            activeHubUrl = "https://alpha.example",
                            pairedHubs = listOf("https://alpha.example"),
                            hasActiveFilters = hasActiveFilters,
                            searchExpanded = searchExpanded,
                            searchQuery = "",
                            onOpenSearch = {},
                            onSearchQueryChange = {},
                            searchMode = app.hapi.companion.feature.sessions.SessionSearchMode.METADATA,
                            onSearchModeChange = { scopes += 1 },
                            contentSearchAvailable = true,
                            onCloseSearch = {},
                            onOpenFilters = { filtersOpen += 1 },
                            onSwitchHub = {},
                            onPairAnotherHub = {},
                            onOpenSettings = {},
                            onSignOut = {},
                            fueAcknowledged = acknowledged,
                            fueEngaging = engaging,
                            onFueEngage = { engaging = it },
                            onFueAcknowledge = { feature ->
                                engaging = null
                                acknowledged = acknowledged + feature
                            },
                            viewMenu = {
                                SessionViewMenu(
                                    state = SessionListUiState(
                                        rows = emptyList(),
                                        machineFilters = emptyList(),
                                        activeMachineFilter = null,
                                        isRefreshing = false,
                                        hasLoaded = true,
                                        isOffline = false,
                                        order = SessionListOrder(SessionListSort.LastMessage, activeFirst = true),
                                    ),
                                    onSelectSort = {},
                                    onSetActiveFirst = {},
                                    onSelectStatus = {},
                                    onSetUnreadOnly = {},
                                    onSelectMachine = {},
                                    onDateRangeChange = { _, _ -> },
                                    onClearDates = {},
                                    onDismissRequest = {},
                                    onReset = {},
                                    fueCallout = if (
                                        FueFeature.SESSION_LIST_VIEW_MENU.status(acknowledged, engaging) != FueStatus.ACKNOWLEDGED
                                    ) {
                                        FueCalloutTexts(
                                            title = "New: sort & filter",
                                            body = "Change the sort order.",
                                            dismissLabel = "Got it",
                                            closeLabel = "Close explainer",
                                            onDismiss = {
                                                engaging = null
                                                acknowledged = acknowledged + FueFeature.SESSION_LIST_VIEW_MENU
                                            },
                                        )
                                    } else {
                                        null
                                    },
                                )
                            },
                            viewMenuOpen = filtersOpen > 0,
                            onViewMenuDismiss = { filtersOpen = 0 },
                        )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun dots() = compose.onAllNodesWithTag("fue-dot").fetchSemanticsNodes(atLeastOneRootRequired = false).size

    @Test
    fun `the sort and filter button carries the badge until it is first used`() {
        mount()
        assertEquals(1, dots())

        compose.onNodeWithTag("home-filter-button").performClick()
        compose.waitForIdle()
        // Used once: the dot stops pulsing and stays (still not acknowledged) —
        // here the menu is open and its explainer is on screen.
        compose.onNodeWithTag("fue-callout-session-list-view-menu").assertIsDisplayed()
        assertEquals(1, filtersOpen)
    }

    @Test
    fun `acknowledging the menu's explainer takes the badge away for good`() {
        mount()
        compose.onNodeWithTag("home-filter-button").performClick()
        compose.waitForIdle()

        compose.onNodeWithTag("fue-got-it").performClick()
        compose.waitForIdle()
        assertEquals(setOf(FueFeature.SESSION_LIST_VIEW_MENU), acknowledged)

        // The badge is gone, and the menu still on screen no longer explains itself.
        assertEquals(0, dots())
        assertFalse(
            compose.onAllNodesWithTag("fue-callout-session-list-view-menu")
                .fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty(),
        )
    }

    @Test
    fun `filtered views give the corner to the filters dot, not to the badge`() {
        mount(hasActiveFilters = true)
        // The "filters are on" marker is the list's own (6px link dot); the
        // first-sighting badge waits until the view is uncustomized again — the
        // web's `!customized && fue.status !== 'acknowledged'`.
        assertEquals(0, dots())
        compose.onNodeWithTag("hapi-header-dot").assertExists()
    }

    @Test
    fun `the search scope endcap explains itself once and then falls silent`() {
        mount(searchExpanded = true)
        assertEquals(1, dots())
        compose.onNodeWithTag("home-search-scope").performClick()
        compose.waitForIdle()
        assertEquals(1, scopes)

        compose.onNodeWithTag("fue-callout-search-scope").assertIsDisplayed()
        compose.onNodeWithTag("fue-got-it").performClick()
        compose.waitForIdle()
        assertEquals(setOf(FueFeature.SESSION_LIST_SEARCH_SCOPE), acknowledged)
        assertEquals(0, dots())
        assertFalse(
            compose.onAllNodesWithTag("fue-callout-search-scope")
                .fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty(),
        )
    }

    @Test
    fun `acknowledged badges are silent from the first frame`() {
        acknowledged = FueFeature.entries.toSet()
        mount(searchExpanded = true)
        assertEquals(0, dots())
        compose.onNodeWithTag("home-search-scope").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("fue-callout-search-scope").assertDoesNotExist()
    }
}
