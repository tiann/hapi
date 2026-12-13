package app.hapi.companion

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.navigation.NavHostController
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.navigation
import androidx.navigation.compose.rememberNavController
import androidx.test.core.app.ActivityScenario
import app.hapi.companion.feature.sessions.ChatOpenTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/** Uses a real Android saved-state round trip, but simple destinations and no live Hub. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class HubNavigationRestorationTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val activeHubUrl = mutableStateOf<String?>(HUB_A)
    private lateinit var navController: NavHostController
    private var firstComposedDestination: String? = null
    private val composedTargets = mutableListOf<Pair<String, ChatOpenTarget>>()

    @Test fun sameHubRecreationKeepsTheExactOpenChat() = withNavigation { scenario ->
        openChat()
        scenario.recreate()
        scenario.mountNavigation()

        assertEquals("NavHost must have restored the chat before the Hub guard runs", Routes.CHAT, firstComposedDestination)
        assertDestination(Routes.CHAT, SESSION)
    }

    @Test fun chatSearchRouteRoundTripsUnicodeAndReservedCharacters() = withNavigation {
        val target = ChatOpenTarget("m/#&?+", "中 文 + 100%?x=a&y=b/#", "req/&+")
        compose.runOnIdle {
            navController.navigate(Routes.chat(SESSION, target))
            val unbound = checkNotNull(navController.currentBackStackEntry)
            assertEquals(target, unbound.chatOpenTarget())
            assertFalse(unbound.isChatFromHub(HUB_A))
            assertFalse(unbound.isChatFromHub(HUB_B))
        }
    }

    @Test fun chatRouteIgnoresIncompleteSearchButKeepsIndependentPendingRequest() = withNavigation {
        assertEquals(Routes.chat(SESSION), Routes.chat(SESSION, ChatOpenTarget(messageId = "m", messageQuery = " ")))
        compose.runOnIdle {
            navController.navigate("chat/$SESSION?messageId=unpaired&pendingRequestId=req")
            assertEquals(ChatOpenTarget(pendingRequestId = "req"), navController.currentBackStackEntry?.chatOpenTarget())
            navController.navigate(Routes.chat(SESSION, ChatOpenTarget("message", "null")))
            assertEquals(ChatOpenTarget("message", "null"), navController.currentBackStackEntry?.chatOpenTarget())
        }
    }

    @Test fun consumedTargetReplacesOnlyTheActiveChatEntryAndSurvivesRestoration() = withNavigation { scenario ->
        val target = ChatOpenTarget(messageId = "message", messageQuery = "find me")
        compose.runOnIdle {
            navController.navigateHubChat(HUB_A, SESSION, target)
            val initial = checkNotNull(navController.currentBackStackEntry)
            val initialStore = initial.viewModelStore
            navController.navigate(Routes.files(SESSION))
            navController.replaceConsumedChatTarget(initial, SESSION)
            assertEquals(Routes.FILES, navController.currentDestination?.route)
            navController.popBackStack()
            navController.replaceConsumedChatTarget(initial, SESSION)
            val clean = checkNotNull(navController.currentBackStackEntry)
            assertEquals(initial.id, clean.id)
            assertSame(initialStore, clean.viewModelStore)
            assertNull(clean.chatOpenTarget())
            assertTrue(clean.isChatFromHub(HUB_A))
            assertFalse(clean.isChatFromHub(HUB_B))
            assertEquals(Routes.HOME, navController.previousBackStackEntry?.destination?.route)
        }
        scenario.recreate()
        scenario.mountNavigation()
        compose.runOnIdle {
            assertEquals(Routes.CHAT, navController.currentDestination?.route)
            assertNull(navController.currentBackStackEntry?.chatOpenTarget())
            navController.popBackStack()
            assertEquals(Routes.HOME, navController.currentDestination?.route)
        }
    }

    @Test fun outgoingTargetCannotUseTheNewHubWithTheSameSessionAndMessageIds() = withNavigation {
        val first = ChatOpenTarget("same-message", "from A")
        val second = ChatOpenTarget("same-message", "from B")
        compose.runOnIdle { navController.navigateHubChat(HUB_A, SESSION, first) }
        compose.runOnIdle {
            val exiting = checkNotNull(navController.currentBackStackEntry)
            assertTrue(exiting.isChatFromHub(HUB_A))
            activeHubUrl.value = HUB_B
            // Guard during the transition, before HandleActiveHubNavigation has popped the old entry.
            assertFalse(exiting.isChatFromHub(HUB_B))
        }
        assertDestination(Routes.HOME)
        compose.runOnIdle { navController.navigateHubChat(HUB_B, SESSION, second) }
        compose.runOnIdle { assertEquals(setOf(HUB_A to first, HUB_B to second), composedTargets.toSet()) }
    }

    @Test fun restoringATargetOnlyAcceptsItsBoundHub() = withNavigation { scenario ->
        val target = ChatOpenTarget("message", "A only")
        compose.runOnIdle { navController.navigateHubChat(HUB_A, SESSION, target) }
        scenario.recreate()
        scenario.mountNavigation(hubUrl = HUB_A)
        compose.runOnIdle {
            val restored = checkNotNull(navController.currentBackStackEntry)
            assertEquals(target, restored.chatOpenTarget())
            assertTrue(restored.isChatFromHub(HUB_A))
            assertFalse(restored.isChatFromHub(HUB_B))
            composedTargets.clear()
        }
        scenario.recreate()
        scenario.mountNavigation(hubUrl = HUB_B)
        assertDestination(Routes.HOME)
        compose.runOnIdle { assertTrue(composedTargets.none { (hub, seen) -> hub == HUB_B && seen == target }) }
    }

    @Test fun newTargetDoesNotReuseTheSameChatEntryWhenTheWideSidebarHasNoHomeToPopTo() = withNavigation {
        val target = ChatOpenTarget("new-target", "find")
        compose.runOnIdle {
            navController.navigate(Routes.PAIRING) { popUpTo(0) { inclusive = true } }
            navController.navigateHubChat(HUB_A, SESSION) { launchSingleTop = true }
            val ordinary = checkNotNull(navController.currentBackStackEntry)
            navController.navigateHubChat(HUB_A, SESSION, target) {
                popUpTo(Routes.HOME)
                launchSingleTop = true
            }
            val focused = checkNotNull(navController.currentBackStackEntry)
            assertTrue(focused.id != ordinary.id)
            assertEquals(target, focused.chatOpenTarget())
            assertTrue(focused.isChatFromHub(HUB_A))
        }
    }

    @Test fun switchingHubPopsTheOldChatAndItsFiles() = withNavigation {
        openChat()
        compose.runOnIdle { navController.navigate(Routes.files(SESSION)) }
        assertDestination(Routes.FILES, SESSION)

        compose.runOnIdle { activeHubUrl.value = HUB_B }

        assertDestination(Routes.HOME)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    @Test fun switchingHubInSharePickerKeepsTheRequestButClearsTheOldChat() = withNavigation { scenario ->
        openChat()
        openSharePicker()

        compose.runOnIdle { activeHubUrl.value = HUB_B }

        assertSharePicker()
        compose.runOnIdle { navController.popBackStack() }
        assertDestination(Routes.HOME)
        scenario.recreate()
        scenario.mountNavigation()
        assertDestination(Routes.HOME)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    @Test fun cancellingShareAfterSwitchingHubCreatesHomeWhenItWasNotOnTheStack() = withNavigation {
        compose.runOnIdle {
            // A bind link clears the stack to Pairing; a notification can open
            // a chat directly while the previously paired Hub is still active.
            navController.navigate(Routes.PAIRING) { popUpTo(0) { inclusive = true } }
            navController.navigate(Routes.chat(SESSION)) {
                popUpTo(Routes.HOME)
                launchSingleTop = true
            }
            assertEquals(Routes.PAIRING_LANDING, navController.previousBackStackEntry?.destination?.route)
        }
        assertDestination(Routes.CHAT, SESSION)
        openSharePicker()

        compose.runOnIdle { activeHubUrl.value = HUB_B }

        assertSharePicker()
        compose.runOnIdle { navController.popBackStack() }
        assertDestination(Routes.HOME)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    @Test fun sameHubRecreationRetainsTheChatUnderTheSharePicker() = withNavigation { scenario ->
        openChat()
        openSharePicker()

        scenario.recreate()
        scenario.mountNavigation()

        assertSharePicker()
        compose.runOnIdle { navController.popBackStack() }
        assertDestination(Routes.CHAT, SESSION)
    }

    @Test fun switchingHubWhileRecreatingDoesNotRetainTheOldChat() = withNavigation { scenario ->
        openChat()
        scenario.recreate()
        scenario.mountNavigation(hubUrl = HUB_B)

        assertEquals(Routes.CHAT, firstComposedDestination)
        assertDestination(Routes.HOME)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    @Test fun removingTheLastHubStillClearsTheStackAndShowsPairing() = withNavigation {
        openChat()

        compose.runOnIdle { activeHubUrl.value = null }

        assertDestination(Routes.PAIRING_LANDING)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    @Test fun aPairedColdStartWithNoSavedStackOpensHome() = withNavigation {
        assertDestination(Routes.HOME)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    @Test fun terminalRouteMatchesPatternAndPopsCleanlyOnHubSwitch() = withNavigation {
        // P6z: the terminal carries the session rail's fold too
        // (`sidebar={sidebar}`), so it renders with the rail as the chat has it.
        assertEquals("chat/{sessionId}/terminal?sidebar={sidebar}", Routes.TERMINAL)
        assertEquals("chat/$SESSION/terminal", Routes.terminal(SESSION))
        org.junit.Assert.assertTrue(Routes.TERMINAL in hubScopedSessionRoutes)

        openChat()
        compose.runOnIdle { navController.navigate(Routes.terminal(SESSION)) }
        assertDestination(Routes.TERMINAL, SESSION)

        compose.runOnIdle { activeHubUrl.value = HUB_B }

        assertDestination(Routes.HOME)
        compose.runOnIdle { assertNull(navController.previousBackStackEntry) }
    }

    private fun withNavigation(block: (ActivityScenario<ComponentActivity>) -> Unit) {
        ActivityScenario.launch(ComponentActivity::class.java).use { scenario ->
            scenario.mountNavigation()
            block(scenario)
        }
    }

    private fun ActivityScenario<ComponentActivity>.mountNavigation(hubUrl: String? = activeHubUrl.value) {
        onActivity { activity ->
            firstComposedDestination = null
            activeHubUrl.value = hubUrl
            activity.setContent {
                val nav = rememberNavController()
                val hub = activeHubUrl.value
                val start = remember { if (hub == null) Routes.PAIRING else Routes.HOME }
                HandleActiveHubNavigation(nav, hub)
                NavHost(nav, startDestination = start) {
                    composable(Routes.HOME) { BasicText("Sessions") }
                    composable(Routes.CHAT, arguments = chatNavArguments) { entry ->
                        val currentHub = activeHubUrl.value ?: return@composable
                        if (!entry.isChatFromHub(currentHub)) return@composable
                        val target = entry.chatOpenTarget()
                        if (target != null) SideEffect { composedTargets += currentHub to target }
                        BasicText("Chat")
                    }
                    composable(Routes.TERMINAL) { BasicText("Terminal") }
                    composable(Routes.FILES) { BasicText("Files") }
                    composable(Routes.SHARE) { BasicText("Share") }
                    navigation(startDestination = Routes.PAIRING_LANDING, route = Routes.PAIRING) {
                        composable(Routes.PAIRING_LANDING) { BasicText("Pair a Hub") }
                    }
                }
                val destinationBeforeEffects = nav.currentDestination?.route
                SideEffect {
                    navController = nav
                    if (firstComposedDestination == null) firstComposedDestination = destinationBeforeEffects
                }
            }
        }
        compose.waitForIdle()
    }

    private fun openChat() {
        compose.runOnIdle { navController.navigate(Routes.chat(SESSION)) }
        assertDestination(Routes.CHAT, SESSION)
    }

    private fun openSharePicker() {
        compose.runOnIdle { navController.navigate(Routes.share(REQUEST)) }
        assertSharePicker()
    }

    private fun assertSharePicker() {
        compose.runOnIdle {
            assertEquals(Routes.SHARE, navController.currentDestination?.route)
            assertEquals(REQUEST, navController.currentBackStackEntry?.arguments?.getString("requestId"))
        }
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
        const val HUB_A = "https://a.example.test"
        const val HUB_B = "https://b.example.test"
        const val SESSION = "session-a"
        const val REQUEST = "share-a"
    }
}
