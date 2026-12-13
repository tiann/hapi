package app.hapi.companion.feature.home

import app.hapi.companion.Routes
import app.hapi.protocol.markdown.HrefDecision
import app.hapi.protocol.markdown.HrefPolicy
import app.hapi.protocol.markdown.SIDEBAR_HIDDEN
import java.io.File
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * P6z C: the rail's fold follows the reader through a session, not only on its
 * chat page.
 *
 * On the web `sidebar=hidden` is the session layout's state (`router.tsx`): the
 * layout rewrites the search onto whatever child page is up — the files browser,
 * one file, the terminal, the new-session form — so a reload, a link or a back
 * press all land on a page that still has the rail folded. The native side keeps
 * the state in the route, so every one of those pages declares the search, builds
 * it, and reads it back; [foldsWideWorkspaceSidebar] is the one decision the wide
 * workspace makes from it.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class P6zSidebarFoldTest {

    // ---------------------------------------------------------------- routes --

    @Test
    fun `every session child page builds and reads the fold`() {
        assertEquals("chat/s1", Routes.chat("s1"))
        assertEquals("chat/s1?$SIDEBAR_PARAM=hidden", Routes.chat("s1", sidebarHidden = true))

        assertEquals("chat/s1/files", Routes.files("s1"))
        assertEquals("chat/s1/files?$SIDEBAR_PARAM=hidden", Routes.files("s1", sidebarHidden = true))

        assertEquals("chat/s1/terminal", Routes.terminal("s1"))
        assertEquals("chat/s1/terminal?$SIDEBAR_PARAM=hidden", Routes.terminal("s1", sidebarHidden = true))

        val encoded = Routes.encodeFilePath("src/a b.md")
        assertEquals("chat/s1/file?path=$encoded", Routes.fileViewer("s1", "src/a b.md"))
        assertEquals(
            "chat/s1/file?path=$encoded&staged=true&line=12&$SIDEBAR_PARAM=hidden",
            Routes.fileViewer("s1", "src/a b.md", staged = true, line = 12, sidebarHidden = true),
        )

        assertEquals("newSession", Routes.newSession())
        assertEquals("newSession?$SIDEBAR_PARAM=hidden", Routes.newSession(sidebarHidden = true))
        assertEquals(
            "newSession?machineId=m1&directory=%2Frepo&$SIDEBAR_PARAM=hidden",
            Routes.newSession(machineId = "m1", directory = "/repo", sidebarHidden = true),
        )
    }

    @Test
    fun `the wide workspace reads the fold off each session page`() {
        // The chat and every page that hangs off it.
        for (route in listOf(Routes.CHAT, Routes.FILES, Routes.TERMINAL, Routes.FILE_VIEWER, Routes.NEW_SESSION)) {
            assertTrue(foldsWideWorkspaceSidebar(route, sidebarHidden = true), route)
            assertFalse(foldsWideWorkspaceSidebar(route, sidebarHidden = false), route)
        }
        // The session list is the rail: a hidden search cannot fold it away.
        assertFalse(foldsWideWorkspaceSidebar(Routes.HOME, sidebarHidden = true))
        // Pages with a rail of their own, or none.
        assertFalse(foldsWideWorkspaceSidebar(Routes.SETTINGS, sidebarHidden = true))
        assertFalse(foldsWideWorkspaceSidebar(Routes.BROWSE, sidebarHidden = true))
        assertFalse(foldsWideWorkspaceSidebar(null, sidebarHidden = true))
        // And `keepsWideWorkspaceSidebar` still answers the same thing it did.
        assertTrue(keepsWideWorkspaceSidebar(1200, Routes.FILES))
        assertFalse(keepsWideWorkspaceSidebar(1200, Routes.FILES, sidebarHidden = true))
    }

    @Test
    fun `a deep link's fold reaches the page it names`() {
        val files = (HrefPolicy.classify("/sessions/s1/files?sidebar=hidden") as HrefDecision.Navigate).target
        assertEquals(Routes.files("s1", sidebarHidden = true), files)
        assertTrue(assertNotNull(parseWideSessionRoute(files)).sidebarHidden)

        val terminal = (HrefPolicy.classify("/sessions/s1/terminal?sidebar=hidden") as HrefDecision.Navigate).target
        assertEquals(Routes.terminal("s1", sidebarHidden = true), terminal)
        assertTrue(assertNotNull(parseWideSessionRoute(terminal)).sidebarHidden)

        val encoded = Routes.encodeFilePath("src/a.kt")
        val file = (
            HrefPolicy.classify("/sessions/s1/file?path=src/a.kt&staged=true&line=12&sidebar=hidden")
                as HrefDecision.Navigate
            ).target
        // `HrefPolicy` and `Routes` spell the same page the same way: path, diff
        // side, line, then the fold.
        assertEquals("chat/s1/file?path=$encoded&staged=true&line=12&sidebar=hidden", file)
        assertEquals(
            Routes.fileViewer("s1", "src/a.kt", staged = true, line = 12, sidebarHidden = true),
            file,
        )
        val parsed = assertNotNull(parseWideSessionRoute(file))
        assertEquals(encoded, parsed.encodedPath)
        assertTrue(parsed.sidebarHidden)

        // Without the search, the plain page either way.
        assertEquals("chat/s1/files", (HrefPolicy.classify("/sessions/s1/files") as HrefDecision.Navigate).target)
        assertFalse(assertNotNull(parseWideSessionRoute("chat/s1/files")).sidebarHidden)
    }

    // ------------------------------------------------------------ navigation --

    @Test
    fun `the app folds the rail on any session page and carries it forward`() {
        val nav = repoRoot()
            .resolve("android/app/src/main/kotlin/app/hapi/companion/Navigation.kt")
            .readText()

        // The route patterns declare the search on every session page.
        for (pattern in listOf(Routes.FILES, Routes.TERMINAL, Routes.FILE_VIEWER, Routes.NEW_SESSION)) {
            assertTrue(pattern.contains("sidebar={sidebar}"), pattern)
        }
        // One reading of it, one decision, one writer.
        assertTrue(nav.contains("foldsWideWorkspaceSidebar("), "the fold is one decision")
        assertTrue(nav.contains("fun NavBackStackEntry.routeWithSidebar("), "a page respells itself with the fold")
        assertTrue(nav.contains("fun NavHostController.setSidebarHidden("))
        // A child page opened from the chat keeps its fold…
        assertTrue(nav.contains("Routes.files(sessionId, sidebarHidden = entry.sidebarHidden())"))
        assertTrue(nav.contains("Routes.terminal(sessionId, sidebarHidden = entry.sidebarHidden())"))
        // …and a new-session form opened from a folded workspace stays folded.
        assertTrue(nav.contains("navController.currentSidebarHidden()"))
        // The toggle is offered on the session's pages, not only on the chat.
        assertTrue(
            nav.contains("currentRoute in app.hapi.companion.feature.home.wideWorkspaceSidebarRoutes"),
            "the fold control is not chat-only",
        )
    }

    private fun repoRoot(): File {
        val fixtures = File(checkNotNull(System.getProperty("hapi.fixtures.dir")))
        return fixtures.parentFile.parentFile
    }

    private companion object {
        const val SIDEBAR_PARAM = "sidebar"
    }
}