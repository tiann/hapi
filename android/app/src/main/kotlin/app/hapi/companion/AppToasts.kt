package app.hapi.companion

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import app.hapi.companion.feature.sessions.LocalSessionActionFailures
import app.hapi.companion.feature.sessions.SessionActionFailures
import app.hapi.companion.feature.sessions.SessionActionFailureDialog
import androidx.navigation.NavHostController
import app.hapi.companion.di.HubGraph
import app.hapi.companion.feature.toasts.HubToasts
import app.hapi.companion.feature.toasts.incomingToast
import app.hapi.companion.feature.toasts.incomingToastStrings
import app.hapi.companion.ui.components.HapiToastHost
import app.hapi.companion.ui.components.HapiToastHostState
import app.hapi.companion.ui.components.HapiToastWords
import app.hapi.companion.ui.components.LocalHapiToasts

/**
 * The app's toasts (web `ToastProvider` wrapped around the app and
 * `ToastContainer` mounted over it, once): [content] — the pages — is composed
 * under [LocalHapiToasts], so every page shows into the one strip, and the
 * strip is drawn over the top edge of whatever page is up.
 *
 * A toast the hub pushes over the sync stream (web `handleToast`: a
 * permission request, an agent waiting for input, a task that finished…) is
 * put into the user's words and shown there; touched, it opens the
 * conversation it is about, as the web's does. Dragged up, it goes — the
 * phone's way of clearing a notification.
 */
@Composable
internal fun AppToasts(
    navController: NavHostController,
    /** The hub the app is on; null (not paired yet) means there is no stream to hear toasts on. */
    hubGraph: HubGraph?,
    /** The app's queue of failed session actions (web `SessionActionErrorDialog`, mounted once at the root). */
    failures: SessionActionFailures = remember { SessionActionFailures() },
    content: @Composable () -> Unit,
) {
    val toasts = remember { HapiToastHostState() }
    val words = incomingToastStrings()
    val latestNavigate by rememberUpdatedState<(String) -> Unit> { route ->
        // Already in that conversation: the web's router lands on it again, it does not stack another.
        navController.navigate(route) { launchSingleTop = true }
    }
    // Heard for as long as it is the same hub in the same language: the words are the key too.
    LaunchedEffect(hubGraph, words) {
        val hub = hubGraph ?: return@LaunchedEffect
        hub.toasts.collect { event ->
            val (title, body) = incomingToast(event.data.title, event.data.body, words)
            toasts.show(
                HapiToastWords(
                    title = title,
                    body = body,
                    onClick = { HubToasts.routeFor(event)?.let { latestNavigate(it) } },
                ),
            )
        }
    }
    CompositionLocalProvider(LocalHapiToasts provides toasts, LocalSessionActionFailures provides failures) {
        Box(Modifier.fillMaxSize()) {
            content()
            // Over everything, as the web's toasts are (`fixed … z-50`): under the status bar's inset and 16px, centred.
            HapiToastHost(toasts, Modifier.align(Alignment.TopCenter))
            // The one modal that says a session action failed, over whatever page is up (web `SessionActionErrorDialog`).
            failures.current?.let { failure ->
                SessionActionFailureDialog(failure, onClose = { failures.dismiss(failure) })
            }
        }
    }
}
