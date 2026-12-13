package app.hapi.companion.feature.sessions

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6p C and D, as the two prompts say them:
 *
 * C. a group's Archive all that only partly landed (`ProjectGroupRow.tsx:74-98`
 *    → `dialog.archiveAll.failed`): the failure dialog says how many of how
 *    many the hub did not confirm, not one row's sentence for all of them.
 * D. a delete prompt whose session still has an archive on its way
 *    (`DeleteSessionDialog.tsx:29-77`): Delete reads "Waiting for archive to
 *    finish…", stands disabled, and the description says archiving is still in
 *    progress — until that archive has an answer.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SessionOpsDialogsP6pTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `a delete waits while its own archive is still on its way and can confirm once it lands`() {
        val inFlight = mutableStateOf(setOf("s1"))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                DeleteSessionDialog(
                    sessionTitle = "fx: event-compact-summary",
                    onConfirm = {},
                    onDismiss = {},
                    sessionId = "s1",
                    archiveInFlight = inFlight.value,
                )
            }
        }
        compose.waitForIdle()

        // Waiting for the archive: the web's waiting words are the description…
        compose.onNodeWithText(
            "Archiving is still in progress. Wait for it to finish, then confirm deletion.",
        ).assertIsDisplayed()
        // …and Delete cannot be pressed while the archive is unanswered.
        compose.onNodeWithText("Waiting for archive to finish…").assertIsDisplayed().assertIsNotEnabled()
        compose.onNodeWithText("Delete").assertDoesNotExist()

        // The archive landed (or the hub refused it — both clear the mark): the
        // ordinary prompt is back, with Delete usable again.
        compose.runOnIdle { inFlight.value = emptySet() }
        compose.waitForIdle()
        compose.onNodeWithText("Waiting for archive to finish…").assertDoesNotExist()
        compose.onNodeWithText("Delete").assertIsDisplayed().assertIsEnabled()
    }

    @Test
    fun `another session's archive never holds this prompt`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                DeleteSessionDialog(
                    sessionTitle = "fx: event-compact-summary",
                    onConfirm = {},
                    onDismiss = {},
                    sessionId = "s2",
                    archiveInFlight = setOf("s1"),
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithText("Delete").assertIsDisplayed().assertIsEnabled()
    }

    @Test
    fun `a partly-landed Archive all says how many of how many in the failure dialog`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                SessionActionFailureDialog(
                    failure = SessionActionFailure.Archive(
                        sessionId = "s1",
                        message = null,
                        failed = 2,
                        total = 3,
                    ),
                    onClose = {},
                )
            }
        }
        compose.waitForIdle()

        // Web `dialog.archiveAll.failed`: "{n} of {total} sessions not archived."
        compose.onNodeWithText("2 of 3 sessions not archived.").assertIsDisplayed()
        // It is still the archive failure dialog, closed by its one word.
        compose.onNodeWithText("Archive could not be confirmed").assertIsDisplayed()
        compose.onNodeWithText("Close").assertIsDisplayed()
    }
}
