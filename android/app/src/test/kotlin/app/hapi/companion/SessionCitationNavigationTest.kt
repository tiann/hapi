package app.hapi.companion

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.test.core.app.ActivityScenario
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Session-citation navigation against a REAL `NavController` with the real
 * `Routes.CHAT` pattern (review: "verify A → B → C → Back with a real
 * navigation controller").
 *
 * Every chat is the one destination `chat/{sessionId}`, and Navigation
 * Compose's `launchSingleTop` matches the destination ID even when the
 * arguments differ. The route-string model that used to sit in RoutesTest
 * deduped by full route and could not see that, which is exactly how the
 * original single-top push slipped through: home → A → citation B REPLACED A,
 * so Back skipped the citing chat and landed on home.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class SessionCitationNavigationTest {
    @get:Rule val compose = createEmptyComposeRule()

    private lateinit var navController: NavHostController

    @Test fun followingCitationsPushesOneEntryPerSessionAndBackUnwindsInOrder() = withNavigation {
        openChat(A)
        cite(B)
        cite(C)

        assertStack(A, B, C)

        compose.runOnIdle { assertTrue(navController.popBackStack()) }
        assertCurrent(B)
        compose.runOnIdle { assertTrue(navController.popBackStack()) }
        assertCurrent(A)
        // The citing chat is still there with its own back-stack entry: Back
        // from it lands on home rather than skipping straight past it.
        compose.runOnIdle { assertTrue(navController.popBackStack()) }
        assertEquals(Routes.HOME, navController.currentDestination?.route)
    }

    @Test fun aCitationDoesNotReplaceTheCitingChat() = withNavigation {
        openChat(A)

        cite(B)

        // Regression for the single-top push: B must sit ABOVE A, not swap it.
        compose.runOnIdle { assertNotNull(navController.previousBackStackEntry) }
        assertStack(A, B)
    }

    @Test fun specialCharacterIdsSurviveEveryPushAndPop() = withNavigation {
        // Decoded ids containing '/', '%' and a space must each stay one
        // `{sessionId}` segment through the whole chain and come back decoded
        // after every pop (a raw `a/b` used to match no destination at all).
        val ids = listOf("sess/a", "b%c", "c d")
        openChat(ids[0])
        ids.drop(1).forEach { cite(it) }

        assertStack(*ids.toTypedArray())
        ids.reversed().forEach { id ->
            assertCurrent(id)
            compose.runOnIdle { navController.popBackStack() }
        }
        assertEquals(Routes.HOME, navController.currentDestination?.route)
    }

    @Test fun selfCitationIsRecognisedSoTheCallerCanIgnoreIt() = withNavigation {
        openChat(A)

        // ChatHost consults this before navigating; an identical entry on top
        // would only be a dead duplicate (and nothing re-composes the screen).
        assertTrue(Routes.isSelfCitation(currentSessionId = A, targetId = A))
        assertTrue(Routes.isSelfCitation(currentSessionId = null, targetId = A).not())
        assertTrue(Routes.isSelfCitation(currentSessionId = A, targetId = B).not())
    }

    private fun withNavigation(block: () -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.onActivity { activity ->
                activity.setContent {
                    val nav = rememberNavController()
                    NavHost(nav, startDestination = Routes.HOME) {
                        composable(Routes.HOME) { BasicText("Sessions") }
                        composable(
                            route = Routes.CHAT,
                            arguments = listOf(androidx.navigation.navArgument("sessionId") {
                                type = androidx.navigation.NavType.StringType
                            }),
                        ) { BasicText("Chat") }
                    }
                    SideEffect { navController = nav }
                }
            }
            compose.waitForIdle()
            assertEquals(Routes.HOME, navController.currentDestination?.route)
            block()
        }
    }

    /** The production call behind `ChatHost(onOpenSession = …)`. */
    private fun cite(targetId: String) {
        compose.runOnIdle { navController.navigateToCitedSession(targetId) }
    }

    private fun openChat(id: String) {
        compose.runOnIdle { navController.navigate(Routes.chat(id)) }
        assertCurrent(id)
    }

    /** Session ids on the back stack, oldest first (the NavGraph root entry has no route and is skipped). */
    private fun currentIds(): List<String> = navController.currentBackStack.value
        .filter { it.destination.route != null }
        .map { entry ->
            val route = entry.destination.route ?: return@map "<none>"
            when (route) {
                Routes.HOME -> Routes.HOME
                Routes.CHAT -> entry.arguments?.getString("sessionId") ?: "<none>"
                else -> route
            }
        }

    /** Session ids expected on the stack, oldest first (home implied at the root). */
    private fun assertStack(vararg ids: String) {
        compose.runOnIdle {
            assertEquals(listOf(Routes.HOME) + ids.toList(), currentIds())
        }
    }

    private fun assertCurrent(sessionId: String) {
        compose.runOnIdle {
            assertEquals(Routes.CHAT, navController.currentDestination?.route)
            assertEquals(sessionId, navController.currentBackStackEntry?.arguments?.getString("sessionId"))
        }
    }

    private companion object {
        const val A = "session-a"
        const val B = "session-b"
        const val C = "session-c"
    }
}
