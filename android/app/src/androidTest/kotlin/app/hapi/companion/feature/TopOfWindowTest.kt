package app.hapi.companion.feature

import androidx.activity.ComponentActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.platform.app.InstrumentationRegistry
import app.hapi.companion.R
import app.hapi.companion.feature.chat.ChatHeader
import app.hapi.companion.feature.chat.ChatHeaderUi
import app.hapi.companion.feature.home.HomeTopBar
import app.hapi.companion.ui.components.HapiAppRoot
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test

/**
 * The app is edge-to-edge (`enableEdgeToEdge()` in `MainActivity`): whatever a
 * page puts at the top of the window starts below the status bar and clear of
 * the display cutout. Releases v29.87–v29.89 drew the home header without the
 * bar a `TopAppBar` pads by, so its buttons sat under the notch — on a device
 * only: specimens have no system bars, and the ATD test image has none either
 * (no SystemUI), which is why nothing caught it. This is skipped where there
 * is nothing to be under; `bars-test`, made from the stock image, runs it.
 */
class TopOfWindowTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val searching = mutableStateOf(false)

    @Before fun edgeToEdge() {
        compose.runOnUiThread { compose.activity.enableEdgeToEdge() }
    }

    /** Inset depth in px for the requested status bar or cutout type. */
    private fun insetTop(type: Int): Int = compose.runOnUiThread {
        ViewCompat.getRootWindowInsets(compose.activity.window.decorView)?.getInsets(type)?.top ?: 0
    }

    private fun px(dp: Int): Float = with(compose.density) { dp.dp.toPx() }

    /** Nothing of the page above this line, in px: the deeper of the status bar and the cutout. */
    private fun topOfThePage(): Int {
        val statusBar = insetTop(WindowInsetsCompat.Type.statusBars())
        val cutout = insetTop(WindowInsetsCompat.Type.displayCutout())
        assumeTrue("this device has neither a status bar nor a display cutout", statusBar > 0 || cutout > 0)
        return maxOf(statusBar, cutout)
    }

    /**
     * [node] is centred in the first [rowHeightDp] of a page: it starts no higher
     * than the page's top, and exactly where centring puts it.
     */
    private fun centredInThePagesFirstRow(node: SemanticsNodeInteraction, rowHeightDp: Int) {
        val semantics = node.fetchSemanticsNode()
        val top = semantics.positionInRoot.y
        val page = topOfThePage()
        val centred = page + (px(rowHeightDp) - semantics.size.height) / 2f
        assertTrue(
            "the control starts at $top px, which is above the page's top at $page px (status bar or cutout)",
            top >= page - 0.5f,
        )
        assertEquals("the control's top, centred in the page's first row", centred, top, 1f)
    }

    @Test fun homeHeaderAndItsSearchFieldStartBelowTheStatusBar() {
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                HapiAppRoot {
                    Scaffold(
                        topBar = {
                            HomeTopBar(
                                activeHubUrl = "https://hub.example",
                                pairedHubs = listOf("https://hub.example"),
                                hasActiveFilters = false,
                                searchExpanded = searching.value,
                                searchQuery = "",
                                onOpenSearch = { searching.value = true },
                                onSearchQueryChange = {},
                                onCloseSearch = { searching.value = false },
                                onOpenFilters = {},
                                onSwitchHub = {},
                                onPairAnotherHub = {},
                                onOpenSettings = {},
                                onSignOut = {},
                            )
                        },
                    ) { padding -> Box(Modifier.padding(padding)) {} }
                }
            }
        }

        // The header's row is 48 tall; the hub button is its last glyph.
        centredInThePagesFirstRow(compose.onNodeWithTag("home-hub-button", useUnmergedTree = true), 48)

        compose.runOnIdle { searching.value = true }
        // The search field replaces the header in the same 48.
        centredInThePagesFirstRow(compose.onNodeWithTag("home-search-input", useUnmergedTree = true), 48)
    }

    @Test fun conversationHeaderStartsBelowTheStatusBar() {
        val back = context.getString(R.string.chat_back)
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                HapiAppRoot {
                    Scaffold(
                        topBar = {
                            ChatHeader(
                                header = ChatHeaderUi("Insets", active = false, thinking = false),
                                reconnecting = false,
                                onBack = {},
                                onRetry = {},
                            ) {}
                        },
                    ) { padding -> Box(Modifier.padding(padding)) {} }
                }
            }
        }

        // The back button's 48 target is centred in the 64 header.
        centredInThePagesFirstRow(compose.onAllNodesWithContentDescription(back, useUnmergedTree = true)[0], 64)
    }
}
