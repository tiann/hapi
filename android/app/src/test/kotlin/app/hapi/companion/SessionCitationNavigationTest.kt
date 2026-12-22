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
 *
 * The other half of the contract is one entry per session: a citation to a
 * session already on the stack returns to that entry (each entry owns its own
 * `ChatViewModelHolder`, so two entries for one session meant two view models
 * and a stale draft on the lower one).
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

    @Test fun citingASessionAlreadyOnTheStackReturnsToItsExistingEntry() = withNavigation {
        // A → B → citation back to A. Each back-stack entry owns its own
        // ChatViewModelHolder, so a SECOND `A` entry meant a second view model
        // for the same session: the upper A sends (draft store cleared), the
        // lower A still holds "hello" in memory and offers it again on Back —
        // a double send. The web has one live chat per session id and re-reads
        // the draft on mount; the closest native equivalent (and what the share
        // flow already does) is to return to the entry that is already there.
        openChat(A)
        cite(B)
        cite(A)

        assertStack(A)
        assertCurrent(A)

        // B went with the pop: Back from the returned-to A lands on home rather
        // than on the chat the reader just left (web keeps B in history; one
        // entry per session is the trade).
        compose.runOnIdle { assertTrue(navController.popBackStack()) }
        assertEquals(Routes.HOME, navController.currentDestination?.route)
    }

    @Test fun theStackNeverHoldsTwoEntriesForOneSession() = withNavigation {
        openChat(A)
        cite(B)
        cite(C)

        // A is two entries down: everything above it is popped on the way back.
        cite(A)
        assertStack(A)
        assertCurrent(A)

        // B was popped together with C, so citing it again is a fresh push and
        // A stays single underneath.
        cite(B)
        assertStack(A, B)
        assertCurrent(B)
        compose.runOnIdle { assertTrue(navController.popBackStack()) }
        assertCurrent(A)
        assertEquals(1, currentIds().count { it == A })
    }

    @Test fun aSelfCitationAtTheControllerLevelAddsNoEntry() = withNavigation {
        openChat(A)

        // ChatHost drops self-citations before calling this; the controller
        // helper keeps the one-entry-per-session invariant on its own too.
        cite(A)

        assertStack(A)
        assertCurrent(A)
    }

    @Test fun returningToAnExistingEntryMatchesTheExactDecodedId() = withNavigation {
        // The pop-back is by filled route, so percent-encoded ids must match
        // their own entry only (`sess/a` is one segment, `b%c` is not `b%25c`).
        val odd = "sess/a"
        val other = "b%c"
        openChat(odd)
        cite(other)
        cite(odd)

        assertStack(odd)
        assertCurrent(odd)

        // The popped chat is gone, so citing it again is a fresh push.
        cite(other)
        assertStack(odd, other)
        assertCurrent(other)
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
