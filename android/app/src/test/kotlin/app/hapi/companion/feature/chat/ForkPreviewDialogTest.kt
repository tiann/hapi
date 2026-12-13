package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.feature.sessions.DialogRefusal
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.ForkPreviewTurn
import app.hapi.protocol.chat.ForkPreviewView
import app.hapi.protocol.wire.ForkPreviewCounts
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * UI tests for [ForkPreviewDialog] (`web/src/components/AssistantChat/ForkPreviewDialog.test.tsx`).
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ForkPreviewDialogTest {
    @get:Rule val compose = createComposeRule()

    private val messageView = ForkPreviewView(
        kind = "message",
        keptTurns = listOf(
            ForkPreviewTurn("user", "first question"),
            ForkPreviewTurn("assistant", "first answer"),
        ),
        boundaryText = "second question",
        excludedTurns = emptyList(),
        prefixTruncated = false,
        excludedTruncated = false,
        excludedHidden = 0,
        counts = ForkPreviewCounts(kept = 2, excluded = 1),
    )

    private fun toolOnlyRewindView() = ForkPreviewView(
        kind = "rewind",
        keptTurns = listOf(ForkPreviewTurn("user", "first question")),
        boundaryText = "second question",
        excludedTurns = emptyList(),
        prefixTruncated = false,
        excludedTruncated = true,
        excludedHidden = 3,
        counts = ForkPreviewCounts(kept = 1, excluded = 3),
    )

    @Test
    fun `shows the dsh historical note only for the dsh flow`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                ForkPreviewDialog(
                    view = messageView,
                    prefixMayHaveMore = false,
                    stale = false,
                    loading = false,
                    pending = false,
                    onCancel = {},
                    onConfirm = {},
                    dshHistorical = true,
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-dsh-note").assertIsDisplayed()
        compose.onNodeWithText(
            "Copies the history up to the previous completed round · The new session keeps the same working directory · Files are not rolled back",
        ).assertIsDisplayed()
        // The generic message-mode caption stays.
        compose.onNodeWithText("The new session resumes just before this message · The original session is unchanged").assertIsDisplayed()
    }

    @Test
    fun `omits the dsh historical note for other forks`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                ForkPreviewDialog(
                    view = messageView,
                    prefixMayHaveMore = false,
                    stale = false,
                    loading = false,
                    pending = false,
                    onCancel = {},
                    onConfirm = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-dsh-note").assertDoesNotExist()
    }

    @Test
    fun `shows hub error text inside dialog and clears when view refreshes`() {
        var viewState by mutableStateOf(messageView)
        var refusalState by mutableStateOf<DialogRefusal?>(DialogRefusal.Said("Fork current is not supported for this session"))
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                ForkPreviewDialog(
                    view = viewState,
                    prefixMayHaveMore = false,
                    stale = false,
                    loading = false,
                    pending = false,
                    onCancel = {},
                    onConfirm = {},
                    refusal = refusalState,
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-error").assertIsDisplayed()
        compose.onNodeWithText("Fork current is not supported for this session").assertIsDisplayed()

        // Background refresh (thinking edge) replaces view and clears old refusal.
        viewState = toolOnlyRewindView()
        refusalState = null
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-error").assertDoesNotExist()
    }

    @Test
    fun `keeps deleted-count footer for a rewind that only deletes non-text rows`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                ForkPreviewDialog(
                    view = toolOnlyRewindView(),
                    prefixMayHaveMore = false,
                    stale = false,
                    loading = false,
                    pending = false,
                    onCancel = {},
                    onConfirm = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-excluded").assertIsDisplayed()
        compose.onNodeWithText("and 3 more messages would be removed").assertIsDisplayed()
    }

    @Test
    fun `shows boundary for a current preview that excludes the running turn`() {
        val view = messageView.copy(
            kind = "current",
            boundaryText = "running prompt",
            counts = ForkPreviewCounts(kept = 2, excluded = 1),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                ForkPreviewDialog(
                    view = view,
                    prefixMayHaveMore = false,
                    stale = true,
                    loading = false,
                    pending = false,
                    onCancel = {},
                    onConfirm = {},
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-boundary").assertIsDisplayed()
        compose.onNodeWithTag("fork-preview-boundary-message").assertIsDisplayed()
        compose.onNodeWithText("running prompt").assertIsDisplayed()
        compose.onNodeWithText("Copies up to the last completed turn · The reply still running in the source is not included · The original session is unchanged").assertIsDisplayed()
        compose.onNodeWithTag("fork-preview-stale").assertIsDisplayed()
    }

    @Test
    fun `keeps plain current-tail footer for a current preview without a cut`() {
        val view = messageView.copy(
            kind = "current",
            boundaryText = null,
            counts = ForkPreviewCounts(kept = 2, excluded = 0),
        )
        var confirmed = 0
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) { Box(Modifier.fillMaxSize()) }
                ForkPreviewDialog(
                    view = view,
                    prefixMayHaveMore = false,
                    stale = false,
                    loading = false,
                    pending = false,
                    onCancel = {},
                    onConfirm = { confirmed++ },
                )
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("fork-preview-boundary").assertDoesNotExist()
        compose.onNodeWithText("A copy of this conversation becomes a new session · The original session is unchanged").assertIsDisplayed()
        compose.onNodeWithTag("fork-preview-confirm").performClick()
        assert(confirmed == 1)
    }
}
