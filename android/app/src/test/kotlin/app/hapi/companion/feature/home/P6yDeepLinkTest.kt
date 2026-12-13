package app.hapi.companion.feature.home

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import app.hapi.companion.Routes
import app.hapi.companion.chatOpenTargetOf
import app.hapi.companion.feature.sessions.ChatOpenTarget
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.SIDEBAR_HIDDEN
import java.io.File
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6y A: the SPA deep link contract.
 *
 * Web `router.tsx` reads its session layout out of the URL — `sidebar=hidden`
 * on the session detail route, `messageId`/`messageQuery` for a content-search
 * hit, `pendingRequestId` for a permission card, `path`/`staged` on `file` —
 * and renders `files` ⇄ `file` in one panel `<aside>`. These check that the
 * native side keeps that search on the route it builds, and that the wide
 * workspace sends a session's files to its third column instead of a page (the
 * phone stack keeps the page).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w1280dp-h800dp-xxhdpi")
class P6yDeepLinkTest {

    @get:Rule
    val compose = createAndroidComposeRule<ComponentActivity>()

    @Test
    fun `a session deep link keeps its three chat parameters and the folded rail`() {
        val decision = HrefPolicy.classify(
            "/sessions/s1?messageId=m1&messageQuery=hello%20world&pendingRequestId=q1&sidebar=hidden",
        )
        val target = (decision as? HrefDecision.Navigate)?.target
        assertNotNull(target)
        // The route the app builds for the same destination is the same string:
        // protocol and app spell the search one way (`Routes.chat`).
        assertEquals(
            Routes.chat(
                "s1",
                ChatOpenTarget("m1", "hello world", "q1"),
                sidebarHidden = true,
            ),
            target,
        )
        // And the chat reads it back: the target message, the card, the rail.
        assertEquals(ChatOpenTarget("m1", "hello world", "q1"), chatOpenTargetOf(target))
        val parsed = assertNotNull(parseWideSessionRoute(target))
        assertEquals("s1", parsed.sessionId)
        assertEquals(WideSessionPage.CHAT, parsed.page)
        assertTrue(parsed.sidebarHidden)
    }

    @Test
    fun `a file deep link keeps the path the file viewer reads`() {
        val target = (
            HrefPolicy.classify("/sessions/s1/file?path=src/a%20b.md&staged=true&line=12")
                as HrefDecision.Navigate
            ).target
        assertTrue(target.startsWith("chat/s1/file?path="), target)
        val encoded = target.removePrefix("chat/s1/file?path=").substringBefore('&')
        // One spelling for the path: `HrefPolicy`'s and `Routes`' agree.
        assertEquals(Routes.encodeFilePath("src/a b.md"), encoded)
        assertEquals("src/a b.md", Routes.decodeFilePath(encoded))
        val parsed = assertNotNull(parseWideSessionRoute(target))
        assertEquals(WideSessionPage.FILE, parsed.page)
        assertEquals(encoded, parsed.encodedPath)
        assertEquals(true, parsed.staged)
        assertTrue(target.contains("line=12"))
    }

    @Test
    fun `files and file go to the third column on a wide window and to their page on a phone`() {
        val files = "chat/s1/files"
        val file = "chat/s1/file?path=${Routes.encodeFilePath("src/a.kt")}&staged=false"

        // Web `SessionDetailRoute`: both render in the panel `<aside>`.
        assertEquals(
            WideRouteDestination.Column(assertNotNull(parseWideSessionRoute(files))),
            wideRouteDestination(wideFilesPanel = true, target = files),
        )
        assertEquals(
            WideRouteDestination.Column(assertNotNull(parseWideSessionRoute(file))),
            wideRouteDestination(wideFilesPanel = true, target = file),
        )
        // A phone-sized window has no column: the page keeps its own route.
        assertEquals(WideRouteDestination.Page(files), wideRouteDestination(wideFilesPanel = false, target = files))
        assertEquals(WideRouteDestination.Page(file), wideRouteDestination(wideFilesPanel = false, target = file))

        // Pages that are not the panel's keep their page either way.
        val chat = "chat/s1?messageId=m1&messageQuery=q"
        assertEquals(WideRouteDestination.Page(chat), wideRouteDestination(wideFilesPanel = true, target = chat))
        assertEquals(
            WideRouteDestination.Page("chat/s1/terminal"),
            wideRouteDestination(wideFilesPanel = true, target = "chat/s1/terminal"),
        )
        assertEquals(
            WideRouteDestination.Page("settings/chat"),
            wideRouteDestination(wideFilesPanel = true, target = "settings/chat"),
        )
    }

    @Test
    fun `the route parser reads only the app's own session routes`() {
        assertEquals(
            WideSessionRoute(sessionId = "s1", page = WideSessionPage.FILES, sidebarHidden = true),
            parseWideSessionRoute("chat/s1/files?sidebar=hidden"),
        )
        assertEquals(
            WideSessionRoute(sessionId = "s1", page = WideSessionPage.TERMINAL),
            parseWideSessionRoute("chat/s1/terminal"),
        )
        assertEquals(WideSessionPage.CHAT, assertNotNull(parseWideSessionRoute("chat/s1")).page)
        // Nothing else is a session page of this app.
        assertNull(parseWideSessionRoute("settings/chat"))
        assertNull(parseWideSessionRoute("chat/"))
        assertNull(parseWideSessionRoute("chat/s1/scratchlist"))
        assertNull(parseWideSessionRoute("browse"))
        assertNull(parseWideSessionRoute(""))
    }

    @Test
    fun `the chat page's own search folds the session rail`() {
        // Web `shouldShowSessionSidebar`: the rail is up for the list and for
        // every session page unless the URL folded it away.
        assertTrue(keepsWideWorkspaceSidebar(1200, Routes.CHAT))
        assertFalse(keepsWideWorkspaceSidebar(1200, Routes.CHAT, sidebarHidden = true))
        assertFalse(keepsWideWorkspaceSidebar(412, Routes.CHAT, sidebarHidden = true))
        // The session list itself is the rail; a hidden search cannot fold it
        // away from under the list that *is* the page.
        assertFalse(keepsWideWorkspaceSidebar(1200, Routes.SETTINGS, sidebarHidden = true))
        assertEquals("hidden", SIDEBAR_HIDDEN)
    }

    @Test
    fun `the chat page folds its rail from the workspace's own control`() {
        var toggles = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1280,
                    sidebar = { Box(Modifier.fillMaxSize().testTag("sidebar")) },
                    content = { modifier -> Box(modifier.testTag("page")) },
                    onToggleSidebar = { toggles++ },
                )
            }
        }
        // The rail is there, and its fold control floats over the page — it
        // takes no width from the row.
        compose.onNodeWithTag(WIDE_SIDEBAR_TAG).assertIsDisplayed()
        compose.onNodeWithTag(WIDE_SIDEBAR_HIDE_TAG).assertIsDisplayed()
        compose.onNodeWithTag("page").assertIsDisplayed()
        compose.onNodeWithTag(WIDE_SIDEBAR_HIDE_TAG).performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun `a folded rail leaves the page and the files column in the row`() {
        var toggles = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1280,
                    sidebarVisible = false,
                    panel = { Box(Modifier.fillMaxSize().testTag("panel")) },
                    sidebar = { Box(Modifier.fillMaxSize().testTag("sidebar")) },
                    content = { modifier -> Box(modifier.testTag("page")) },
                    onToggleSidebar = { toggles++ },
                )
            }
        }
        // Web `router.tsx`: `sidebar=hidden` hides the `<nav>`; the panel
        // `<aside>` beside the page stays, and the rail's way back is a control.
        compose.onNodeWithTag(WIDE_SIDEBAR_TAG).assertDoesNotExist()
        compose.onNodeWithTag("page").assertIsDisplayed()
        compose.onNodeWithTag("panel").assertIsDisplayed()
        compose.onNodeWithTag(WIDE_SIDEBAR_HIDE_TAG).assertDoesNotExist()
        compose.onNodeWithTag(WIDE_SIDEBAR_SHOW_TAG).performClick()
        assertEquals(1, toggles)
    }

    @Test
    fun `a workspace without a chat page draws no fold control`() {
        // The session list *is* the rail, and the settings pages own theirs:
        // nothing to fold there.
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                WideWorkspaceScaffold(
                    screenWidthDp = 1280,
                    sidebar = { Box(Modifier.fillMaxSize().testTag("sidebar")) },
                    content = { modifier -> Box(modifier.testTag("page")) },
                )
            }
        }
        compose.onNodeWithTag(WIDE_SIDEBAR_HIDE_TAG).assertDoesNotExist()
        compose.onNodeWithTag(WIDE_SIDEBAR_SHOW_TAG).assertDoesNotExist()
    }

    @Test
    fun `the column is opened as state so one back press closes it`() {
        // The column's back press belongs to `WidePanelBackHandler` (P6x), which
        // is live exactly while the column is. Opening a link's files must
        // therefore *set the column* rather than push a route that would take
        // the press first: two owners would consume one press twice.
        val nav = repoRoot()
            .resolve("android/app/src/main/kotlin/app/hapi/companion/Navigation.kt")
            .readText()
        assertTrue(nav.contains("fun openWideFilesColumn("), "the deep link opens the column")
        assertTrue(nav.contains("wideFilesSessionId = sessionId"), "the column is state, not a route")
        assertTrue(
            nav.contains("wideRouteDestination("),
            "the wide/phone decision is `wideRouteDestination`'s",
        )
        // The arrangement (rail + page + column) is separate from the rail: a
        // folded rail keeps the wide workspace, so the column can still open.
        assertTrue(nav.contains("livesInWideWorkspace(screenWidthDp, currentRoute)"))
        assertTrue(nav.contains("sidebarVisible = showWideSidebar"))
        // A message target pushes an entry that opens on it (`launchSingleTop`
        // off is what `navigateHubChat` does for a target); a plain page is a
        // single-top push.
        assertTrue(nav.contains("navigateHubChat(source.hubUrl, parsed.sessionId, chatTarget)"))
        // The route pattern carries the fold, and the chat route builds it.
        assertTrue(Routes.CHAT.contains("sidebar={sidebar}"), Routes.CHAT)
        assertTrue(Routes.chat("s1", null, sidebarHidden = true).endsWith("?sidebar=hidden"))
        assertEquals("chat/s1", Routes.chat("s1"))
        // A single consumer for the press while the column is up.
        assertEquals(
            1,
            Regex("WidePanelBackHandler\\(").findAll(nav).count(),
            "one handler claims the column's back press",
        )
    }

    private fun repoRoot(): File {
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        return fixtures.parentFile.parentFile
    }
}
