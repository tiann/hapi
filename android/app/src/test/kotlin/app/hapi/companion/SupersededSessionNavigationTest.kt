package app.hapi.companion

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.navArgument
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.test.core.app.ActivityScenario
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6w: a page that hangs off a session — its chat, and the files browser, file
 * viewer and terminal pushed above it — follows the conversation when the hub
 * hands that session to a newer id. The move is one route replacement: the new
 * conversation takes the old chat's place, the pages of the replaced session go
 * with it, and back lands where the old chat would have landed (web
 * `SessionDetailRoute`'s `navigate(replace: true)`).
 *
 * A real `NavHostController` over a minimal graph: the destinations are stubs,
 * the stack is the thing under test.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SupersededSessionNavigationTest {
    @get:Rule val compose = createEmptyComposeRule()

    private lateinit var navController: NavHostController

    @Test
    fun `the chat is replaced by the conversation it was handed to`() = withNavigation {
        openChat(OLD)
        replace(HUB, NEW)

        assertDestination(Routes.CHAT, NEW)
        // Nothing of the replaced session is left to go back to.
        assertEquals(Routes.HOME, navController.previousBackStackEntry?.destination?.route)
    }

    @Test
    fun `the files page above the chat is replaced with it`() = withNavigation {
        openChat(OLD)
        compose.runOnIdle { navController.navigate(Routes.files(OLD)) }
        assertDestination(Routes.FILES, OLD)

        replace(HUB, NEW)

        assertDestination(Routes.CHAT, NEW)
        assertEquals(Routes.HOME, navController.previousBackStackEntry?.destination?.route)
    }

    @Test
    fun `the file viewer follows the session whose workspace it reads`() = withNavigation {
        openChat(OLD)
        compose.runOnIdle { navController.navigate(Routes.fileViewer(OLD, "src/app.ts", mode = "file")) }
        assertEquals(Routes.FILE_VIEWER, navController.currentDestination?.route)

        replace(HUB, NEW)

        assertDestination(Routes.CHAT, NEW)
        assertEquals(Routes.HOME, navController.previousBackStackEntry?.destination?.route)
    }

    @Test
    fun `the terminal follows the conversation it is a shell of`() = withNavigation {
        openChat(OLD)
        compose.runOnIdle { navController.navigate(Routes.terminal(OLD)) }
        assertDestination(Routes.TERMINAL, OLD)

        replace(HUB, NEW)

        assertDestination(Routes.CHAT, NEW)
        assertEquals(Routes.HOME, navController.previousBackStackEntry?.destination?.route)
    }

    @Test
    fun `a page opened without a chat under it takes itself out`() = withNavigation {
        // A restored or shared link straight to `…/files`: the stack is
        // [home, files], and replacing must not leave the dead page beneath.
        compose.runOnIdle { navController.navigate(Routes.files(OLD)) }
        assertDestination(Routes.FILES, OLD)

        replace(HUB, NEW)

        assertDestination(Routes.CHAT, NEW)
        assertEquals(Routes.HOME, navController.previousBackStackEntry?.destination?.route)
    }

    // ------------------------------------------------------------------ gate --

    @Test
    fun `one transition moves a page once, and a second replacement is its own move`() {
        val follow = SupersededSessionFollow()
        // The chat reported it; the files page still on screen reports the same
        // transition a frame later — that is one move, not two.
        assertTrue(follow.claim(OLD, NEW))
        assertFalse(follow.claim(OLD, NEW))
        assertFalse(follow.claim(OLD, "other"))
        // A conversation replaced again is a new transition.
        assertTrue(follow.claim(NEW, "newer"))
        // An id handed to itself is nothing.
        assertFalse(SupersededSessionFollow().claim(OLD, OLD))
    }

    // --------------------------------------------------------------- harness --

    private fun withNavigation(block: () -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    val nav = rememberNavController()
                    NavHost(nav, startDestination = Routes.HOME) {
                        composable(Routes.HOME) { BasicText("Sessions") }
                        composable(Routes.CHAT, arguments = chatNavArguments) { BasicText("Chat") }
                        composable(Routes.FILES, arguments = listOf(sessionArgument)) { BasicText("Files") }
                        composable(Routes.TERMINAL, arguments = listOf(sessionArgument)) { BasicText("Terminal") }
                        composable(
                            Routes.FILE_VIEWER,
                            arguments = listOf(
                                sessionArgument,
                                navArgument("path") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                                navArgument("staged") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                                navArgument("mode") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                                navArgument("line") {
                                    type = NavType.StringType
                                    nullable = true
                                    defaultValue = null
                                },
                            ),
                        ) { BasicText("File") }
                    }
                    SideEffect { navController = nav }
                }
            }
            compose.waitForIdle()
            block()
        }
    }

    private fun openChat(sessionId: String) {
        compose.runOnIdle { navController.navigateHubChat(HUB, sessionId) }
        assertDestination(Routes.CHAT, sessionId)
    }

    private fun replace(hubUrl: String, sessionId: String) {
        compose.runOnIdle { navController.replaceSessionPagesWithChat(hubUrl, sessionId) }
    }

    private fun assertDestination(route: String, sessionId: String? = null) {
        compose.runOnIdle {
            assertEquals(route, navController.currentDestination?.route)
            if (sessionId != null) {
                assertEquals(sessionId, navController.currentBackStackEntry?.arguments?.getString("sessionId"))
            }
        }
    }

    private companion object {
        const val HUB = "https://a.example.test"
        const val OLD = "session-old"
        const val NEW = "session-new"

        val sessionArgument = navArgument("sessionId") { type = NavType.StringType }
    }
}
