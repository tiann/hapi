package app.hapi.companion.feature.home

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.movableContentOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.activity.ComponentActivity
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import app.hapi.companion.Routes
import app.hapi.companion.ui.components.HapiButton
import app.hapi.companion.ui.components.Text
import app.hapi.companion.ui.theme.HapiTheme
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The wide workspace's navigation contract (web `router.tsx` + `SessionDetailRoute`):
 * hub pages keep the session sidebar, the routed page is one host moved between
 * arrangements, and files open inside the third column.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w1280dp-h800dp-xxhdpi")
class WideWorkspaceNavigationTest {

    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun `hub pages keep the session sidebar from 840dp and the rest do not`() {
        val hubPages = listOf(
            Routes.HOME,
            Routes.CHAT,
            Routes.TERMINAL,
            Routes.FILES,
            Routes.FILE_VIEWER,
            Routes.SCRATCHLIST,
            Routes.NEW_SESSION,
        )
        for (route in hubPages) {
            assertTrue(keepsWideWorkspaceSidebar(840, route), "$route at 840dp")
            assertTrue(keepsWideWorkspaceSidebar(1200, route), "$route at 1200dp")
            assertFalse(keepsWideWorkspaceSidebar(839, route), "$route below the breakpoint")
            assertFalse(keepsWideWorkspaceSidebar(412, route), "$route on a phone")
        }
        val replaced = listOf(
            null,
            Routes.BROWSE,
            Routes.PAIRING,
            Routes.SETTINGS,
            Routes.SETTINGS_GENERAL,
            Routes.SETTINGS_DISPLAY,
        )
        for (route in replaced) {
            assertFalse(keepsWideWorkspaceSidebar(1200, route), "$route keeps its own arrangement")
        }
        assertEquals(WIDE_WORKSPACE_MIN_WIDTH_DP, 840)
        assertTrue(wideWorkspaceSidebarRoutes.size >= 7)
    }

    @Test
    fun `chat to files at 1200dp keeps the sidebar beside the page`() {
        val probe = HostProbe()
        // As in `HapiNavigation`: the rail follows the host's own route, and
        // both the controller and the slot live outside the layout branches.
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val nav = rememberNavController()
                val entry by nav.currentBackStackEntryAsState()
                val host = remember { hostSlot(probe, nav) }
                probe.controller = nav
                if (keepsWideWorkspaceSidebar(1200, entry?.destination?.route)) {
                    WideWorkspaceScaffold(
                        screenWidthDp = 1200,
                        sidebar = { Box(Modifier.fillMaxSize().testTag(SIDEBAR)) },
                        content = host,
                    )
                } else {
                    host(Modifier.fillMaxSize())
                }
            }
        }
        compose.onNodeWithTag("chat-pane").assertIsDisplayed()
        compose.onNodeWithTag(SIDEBAR).assertIsDisplayed()

        compose.runOnIdle { probe.controller?.navigate(Routes.FILES) }
        compose.onNodeWithTag("files-pane").assertIsDisplayed()
        // Web `SessionsPage`: a child route keeps the rail, so the list never
        // disappears under the file browser.
        compose.onNodeWithTag(SIDEBAR).assertIsDisplayed()
        assertEquals(1, probe.creations, "the host must not be rebuilt by a child route")
    }

    @Test
    fun `moving the page between the wide and plain arrangements keeps the host`() {
        val wide = mutableStateOf(true)
        val probe = HostProbe()
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val nav = rememberNavController()
                val host = remember { hostSlot(probe, nav) }
                probe.controller = nav
                if (wide.value) {
                    WideWorkspaceScaffold(
                        screenWidthDp = 1200,
                        sidebar = { Box(Modifier.fillMaxSize().testTag(SIDEBAR)) },
                        content = host,
                    )
                } else {
                    host(Modifier.fillMaxSize())
                }
            }
        }
        compose.runOnIdle { assertNotNull(probe.controller).navigate(Routes.FILES) }
        compose.onNodeWithTag("files-pane").assertIsDisplayed()

        // The sidebar goes away (a hub-level page, a phone-sized window): the
        // host is moved, not rebuilt — its back stack and transitions stay.
        compose.runOnIdle { wide.value = false }
        compose.onNodeWithTag(SIDEBAR).assertDoesNotExist()
        compose.onNodeWithTag("files-pane").assertIsDisplayed()
        assertEquals(1, probe.creations)

        compose.runOnIdle { wide.value = true }
        compose.onNodeWithTag(SIDEBAR).assertIsDisplayed()
        compose.onNodeWithTag("files-pane").assertIsDisplayed()
        assertEquals(1, probe.creations, "a layout switch must move the host, never rebuild it")
        compose.runOnIdle { probe.controller?.navigateUp() }
        compose.onNodeWithTag("chat-pane").assertIsDisplayed()
    }

    @Test
    fun `a file opened in the panel renders inside the third column`() {
        val preview = mutableStateOf<WideFilesPanelPreview?>(null)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1200,
                    sidebar = { Box(Modifier.fillMaxSize().testTag(SIDEBAR)) },
                    panel = {
                        WideFilesPanelBody(
                            preview = preview.value,
                            browser = {
                                HapiButton(
                                    label = "src/Main.kt",
                                    onClick = { preview.value = WideFilesPanelPreview("session-1", "src/Main.kt", null) },
                                )
                            },
                            viewer = { file ->
                                Box(Modifier.fillMaxSize().testTag("panel-viewer")) {
                                    Text(file.path)
                                }
                            },
                        )
                    },
                    content = { modifier -> Box(modifier.testTag("routed-pane")) },
                )
            }
        }
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertIsDisplayed()
        compose.onNodeWithTag(SIDEBAR).assertIsDisplayed()
        compose.onNodeWithTag("routed-pane").assertIsDisplayed()

        compose.onNodeWithText("src/Main.kt").performClick()

        // Web `SessionDetailRoute`: `file` renders in the same panel `<aside>`
        // as `files`, so the sidebar, the page and the preview all stay.
        compose.onNodeWithTag(WIDE_FILES_PANEL_VIEWER_TAG).assertIsDisplayed()
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertIsDisplayed()
        compose.onNodeWithTag(SIDEBAR).assertIsDisplayed()
        compose.onNodeWithTag("routed-pane").assertIsDisplayed()
        compose.onNodeWithText("src/Main.kt").assertIsDisplayed()
    }

    // ---------------------------------------------------- the column's back --
    //
    // P6x A: the third column claims the system back press for as long as it is
    // up — its browser counts, not only a file open in it. Before, a press with
    // the browser showing nothing to close fell through to the host, which
    // popped the conversation the column hangs off: the reader lost the session
    // to close a panel. These press the real dispatcher against the same
    // arrangement `Navigation.kt` composes (handler outside the host).

    @Test
    fun `the back press of the browser column closes the column and keeps the conversation`() {
        val harness = PanelBackHarness()
        compose.setContent { harness.Content() }
        compose.onNodeWithTag("chat-pane").assertIsDisplayed()
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertIsDisplayed()

        compose.activity.onBackPressedDispatcher.onBackPressed()
        compose.waitForIdle()

        assertEquals(listOf("panel"), harness.closes)
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertDoesNotExist()
        compose.onNodeWithTag("chat-pane").assertIsDisplayed()
        assertEquals(null, harness.panelSessionId.value, "the column is what closed, not the session")
    }

    @Test
    fun `a browsed file backs out to its browser and a cited one closes the column`() {
        val harness = PanelBackHarness()
        compose.setContent { harness.Content() }
        // Picked in the column's browser: back returns to that browser.
        compose.runOnIdle {
            harness.preview.value = WideFilesPanelPreview("session-1", "src/Main.kt", null)
            harness.fromChatReference.value = false
        }
        compose.waitForIdle()
        compose.activity.onBackPressedDispatcher.onBackPressed()
        compose.waitForIdle()
        assertEquals(listOf("file"), harness.closes)
        assertEquals(null, harness.preview.value)
        assertEquals("session-1", harness.panelSessionId.value, "the column stays for the browser behind it")

        // Cited by the chat: there is no browser step behind it, so back leaves
        // the column altogether.
        compose.runOnIdle {
            harness.preview.value = WideFilesPanelPreview("session-1", "src/Main.kt", null)
            harness.fromChatReference.value = true
        }
        compose.waitForIdle()
        compose.activity.onBackPressedDispatcher.onBackPressed()
        compose.waitForIdle()
        assertEquals(listOf("file", "panel"), harness.closes)
        assertEquals(null, harness.panelSessionId.value)
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertDoesNotExist()
        // One press, one answer: neither branch ran twice.
        assertEquals(2, harness.closes.size)
    }

    @Test
    fun `without a column the press is the pages own`() {
        val harness = PanelBackHarness(panelSessionId = null)
        compose.setContent { harness.Content() }
        compose.onNodeWithTag("chat-pane").assertIsDisplayed()
        compose.onNodeWithTag(WIDE_FILES_PANEL_TAG).assertDoesNotExist()

        compose.activity.onBackPressedDispatcher.onBackPressed()
        compose.waitForIdle()

        assertTrue(harness.closes.isEmpty(), "a page with no column must not answer the column's back press")
    }

    @Test
    fun `the rule names one outcome per press`() {
        // No column: the press belongs to the page under it.
        assertEquals(null, widePanelBackAction(panelSessionId = null, hasPreview = false, fromChatReference = false))
        assertEquals(null, widePanelBackAction(panelSessionId = null, hasPreview = true, fromChatReference = true))
        // The browser with nothing open in it closes the column.
        assertEquals(
            WidePanelBack.CLOSE_PANEL,
            widePanelBackAction(panelSessionId = "session-1", hasPreview = false, fromChatReference = false),
        )
        // With a file, the older rule decides which step is behind it.
        assertEquals(
            WidePanelBack.BROWSER,
            widePanelBackAction(panelSessionId = "session-1", hasPreview = true, fromChatReference = false),
        )
        assertEquals(
            WidePanelBack.CLOSE_PANEL,
            widePanelBackAction(panelSessionId = "session-1", hasPreview = true, fromChatReference = true),
        )
    }

    @Test
    fun `the navigation hands the column to the back handler rather than to the host`() {
        val nav = repoRoot()
            .resolve("android/app/src/main/kotlin/app/hapi/companion/Navigation.kt")
            .readText()
        assertTrue(
            nav.contains("WidePanelBackHandler(") && nav.contains("panelSessionId = panelSessionId,"),
            "the wide workspace must hand its column to `WidePanelBackHandler`",
        )
        // The old rule — a handler enabled only while a file was open inside the
        // column — left the browser's press to the host.
        assertFalse(
            nav.contains("BackHandler(enabled = panelPreview != null)"),
            "the column's press must not be limited to an open file",
        )
    }

    /**
     * The production arrangement of the column's back press (`Navigation.kt`):
     * the handler outside the host, the host in the layout, the column's state
     * where the reader's taps would put it.
     */
    private class PanelBackHarness(panelSessionId: String? = "session-1") {
        val panelSessionId = mutableStateOf(panelSessionId)
        val preview = mutableStateOf<WideFilesPanelPreview?>(null)
        val fromChatReference = mutableStateOf(false)
        val closes = mutableListOf<String>()

        @Composable
        fun Content() {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                val nav = rememberNavController()
                val host = remember { slot(nav) }
                WidePanelBackHandler(
                    panelSessionId = panelSessionId.value,
                    preview = preview.value,
                    fromChatReference = fromChatReference.value,
                    onBackFromFile = {
                        preview.value = null
                        closes += "file"
                    },
                    onClosePanel = {
                        preview.value = null
                        panelSessionId.value = null
                        fromChatReference.value = false
                        closes += "panel"
                    },
                )
                if (panelSessionId.value != null) {
                    WideWorkspaceScaffold(
                        screenWidthDp = 1200,
                        sidebar = { Box(Modifier.fillMaxSize().testTag(SIDEBAR)) },
                        panel = {
                            WideFilesPanelBody(
                                preview = preview.value,
                                browser = { Box(Modifier.fillMaxSize()) },
                                viewer = { file -> Box(Modifier.fillMaxSize()) { Text(file.path) } },
                            )
                        },
                        content = host,
                    )
                } else {
                    host(Modifier.fillMaxSize())
                }
            }
        }

        private fun slot(nav: NavHostController): @Composable (Modifier) -> Unit =
            movableContentOf<Modifier> { modifier ->
                NavHost(navController = nav, startDestination = Routes.CHAT, modifier = modifier) {
                    composable(Routes.CHAT) {
                        Box(Modifier.fillMaxSize().testTag("chat-pane")) { Text("chat") }
                    }
                }
            }
    }

    @Test
    fun `the pages sit in one remembered movable slot and the panel opens files in place`() {
        val nav = repoRoot()
            .resolve("android/app/src/main/kotlin/app/hapi/companion/Navigation.kt")
            .readText()
        assertTrue(
            Regex("""remember\s*\{\s*movableContentOf<Modifier>""").containsMatchIn(nav),
            "the NavHost must live in one remembered movable slot",
        )
        assertTrue(
            nav.contains("content = navHostSlot,") &&
                nav.contains("{ navHostSlot(Modifier.fillMaxSize()) }") &&
                nav.contains("navHostSlot(Modifier.fillMaxSize())"),
            "every arrangement must host the same slot",
        )
        // The rail follows the hub-page route set, and P6y splits the two
        // decisions: the arrangement is `livesInWideWorkspace`, the rail inside
        // it `showWideSidebar` (a chat's `sidebar=hidden` folds only the rail).
        assertTrue(
            nav.contains("livesInWideWorkspace(screenWidthDp, currentRoute)"),
            "the sidebar must follow the hub-page route set",
        )
        assertTrue(nav.contains("sidebarVisible = showWideSidebar"))
        val sidebar = nav.substringAfter("WideWorkspaceScaffold(").substringBefore("content = navHostSlot,")
        assertTrue(
            sidebar.contains("WideFilesPanelBody(") && sidebar.contains("widePreview = WideFilesPanelPreview("),
            "the files panel must open the file in its own column",
        )
        assertFalse(
            sidebar.contains("Routes.fileViewer("),
            "the wide files panel must not route to the full-pane viewer",
        )
    }

    private class HostProbe {
        var controller: NavHostController? = null
        var creations = 0
    }

    /**
     * The production pattern: one `movableContentOf` around a real [NavHost]
     * (whose controller is remembered outside the layout branches). A rebuilt
     * host is visible: it would be recreated, and a fresh one would be back on
     * the start destination.
     */
    private fun hostSlot(probe: HostProbe, nav: NavHostController): @Composable (Modifier) -> Unit =
        movableContentOf<Modifier> { modifier ->
            // `remember` returning `Unit` is the point here (run the counter once per composition), but the checker
            // is right that it reads as an accident; `rememberUpdatedState`-style side effects want `SideEffect`.
            SideEffect { probe.creations += 1 }
            NavHost(navController = nav, startDestination = Routes.CHAT, modifier = modifier) {
                composable(Routes.CHAT) {
                    Box(Modifier.fillMaxSize().testTag("chat-pane")) { Text("chat") }
                }
                composable(Routes.FILES) {
                    Box(Modifier.fillMaxSize().testTag("files-pane")) { Text("files") }
                }
            }
        }

    private fun repoRoot(): File {
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        return fixtures.parentFile.parentFile
    }

    private companion object {
        const val SIDEBAR = "test-sidebar"
    }
}
