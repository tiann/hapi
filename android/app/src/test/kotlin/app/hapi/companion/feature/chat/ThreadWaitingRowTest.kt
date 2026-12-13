package app.hapi.companion.feature.chat

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.unit.dp
import app.hapi.companion.feature.chat.blocks.UserTextBlockView
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.chat.UserTextBlock
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * What a finger does to the line under a prompt the agent does not have yet,
 * in the thread (web `PendingUserMessage`, and a failed row of `UserMessage`).
 * The buttons overhang their 16px line, so each is pressed where it
 * overhangs: 8 above the line, the part that covers the text.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class ThreadWaitingRowTest {
    @get:Rule val compose = createComposeRule()

    private class Session {
        val edited = mutableListOf<String>()
        val cancelled = mutableListOf<String>()
        val delivered = mutableListOf<String>()
        val steered = mutableListOf<String>()
        val retried = mutableListOf<String>()
        val dropped = mutableListOf<String>()
    }

    private fun row(parked: Boolean, canAct: Boolean = true) = QueuedRowUi(
        id = "srv-1", localId = "l-1", text = "Also add the missing tests", attachmentNames = emptyList(), scheduledAt = null,
        canAct = canAct, canSteer = false, canDeliverNow = parked, parked = parked, resumeToSend = parked, sending = !parked, canBeParked = parked,
    )

    private fun block(status: String? = null) = UserTextBlock(
        id = "srv-1", localId = "l-1", createdAt = 0, invokedAt = null, text = "Also add the missing tests",
        attachments = null, status = status, originalText = null, meta = null,
    )

    @Composable
    private fun WaitingLine(row: QueuedRowUi, phase: SendPhase, session: Session) {
        UserTextBlockView(
            block = block(),
            modifier = Modifier.fillMaxSize().padding(top = 100.dp).testTag("row"),
            sendLine = {
                UserSendLine(phase = phase, surface = SendLineSurface.Bubble) {
                    WaitingRowActions(
                        row, SendLineSurface.Bubble,
                        onSteer = { session.steered += it }, onDeliverNow = { session.delivered += it },
                        onRetry = { session.retried += it }, onEdit = { session.edited += it }, onCancel = { session.cancelled += it },
                    )
                }
            },
        )
    }

    @Test
    fun `on its way with no request of its own on this device nothing can be done until the hub has it`() {
        val session = Session()
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    WaitingLine(row(parked = false, canAct = false), SendPhase.Sending, session)
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertTrue(session.cancelled.isEmpty())

        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertTrue(session.edited.isEmpty())
    }

    /** Web `canStopSend`, `cancelLabel`: the request is still out from this device, so it is stopped there — said as "Cancel sending". */
    @Test
    fun `a send on its wire offers ✎ and Cancel sending at once, before the hub has echoed it, and both reach the session`() {
        val session = Session()
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    WaitingLine(row(parked = false, canAct = false).copy(canStopSend = true), SendPhase.Sending, session)
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertContentDescriptionEquals("Cancel sending")

        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("srv-1"), session.cancelled)
        assertEquals(listOf("srv-1"), session.edited)
    }

    /** Web `keepsItsFiles`: what a row carries is in its request, for a retry only — handed back, only its text could follow. */
    @Test
    fun `✎ is not offered for a row that carries files, on its wire or echoed`() {
        val session = Session()
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    WaitingLine(row(parked = false, canAct = false).copy(canStopSend = true, attachmentNames = listOf("shot.jpg")), SendPhase.Sending, session)
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertIsEnabled()
    }

    /** Web `awaitingCancel`: a copy kept for an edit, of a message that may still go out, offers neither Retry nor Edit until the hub has said its cancel stands. */
    @Test
    fun `a failed row kept for an edit offers neither retry nor edit until the hub has answered for the message it was kept for`() {
        val session = Session()
        val awaiting = MutableStateFlow(setOf("l-1"))
        val interactions = ChatInteractions(
            flavor = "claude", permissionOverrides = emptyMap(), resolvePermission = { _, _ -> },
            retryFailedMessage = { session.retried += it },
            dropFailedMessage = { session.dropped += it },
            editFailedMessage = { session.edited += it },
            sendAwaitingCancel = awaiting,
        )
        compose.setContent {
            CompositionLocalProvider(LocalChatInteractions provides interactions) {
                HapiTheme(dynamicColor = false) {
                    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                        UserTextBlockView(block(status = "failed"), modifier = Modifier.fillMaxSize().padding(top = 100.dp))
                    }
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("send-retry", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).assertIsEnabled()
        // And it says why it waits, where a failed row says why it failed.
        compose.onNodeWithTag("user-send-words", useUnmergedTree = true).assertContentDescriptionEquals(
            "Not sent · Not sent — waiting to hear whether the original was cancelled before it can be sent again",
        )

        // The hub said the cancel stands: both come back.
        awaiting.value = emptySet()
        compose.waitForIdle()
        compose.onNodeWithTag("send-retry", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).assertIsEnabled()
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).performClick()
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("l-1"), session.retried)
        assertEquals(listOf("l-1"), session.edited)
        assertEquals(listOf("l-1"), session.dropped)
    }

    @Test
    fun `a parked row sends by its word and a steerable one by its flash`() {
        val session = Session()
        var current by mutableStateOf(row(parked = true))
        compose.setContent {
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    WaitingLine(current, if (current.parked) SendPhase.Parked else SendPhase.Sending, session)
                }
            }
        }
        compose.waitForIdle()
        compose.onNodeWithTag("pending-row-parked-send", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("srv-1"), session.delivered)
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("srv-1"), session.edited)
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("srv-1"), session.cancelled)
        compose.onAllNodesWithTag("pending-row-steer", useUnmergedTree = true).assertCountEquals(0)

        // The agent runs a turn that takes steering: ⚡ where the word was.
        current = current.copy(parked = false, resumeToSend = false, canDeliverNow = false, canSteer = true)
        compose.waitForIdle()
        compose.onNodeWithTag("pending-row-parked-send", useUnmergedTree = true).assertDoesNotExist()
        compose.onNodeWithTag("pending-row-steer", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("srv-1"), session.steered)
    }

    @Test
    fun `a restored failed send shows its reason when known and can be retried edited or dropped`() {
        val session = Session()
        // An expired attempt is restored as failed without a reason; a send that had
        // already failed keeps exactly what the server or network said.
        val reasons = MutableStateFlow(mapOf("l-1" to ""))
        val interactions = ChatInteractions(
            flavor = "claude", permissionOverrides = emptyMap(), resolvePermission = { _, _ -> },
            retryFailedMessage = { session.retried += it },
            dropFailedMessage = { session.dropped += it },
            editFailedMessage = { session.edited += it },
            sendFailures = reasons,
        )
        compose.setContent {
            CompositionLocalProvider(LocalChatInteractions provides interactions) {
                HapiTheme(dynamicColor = false) {
                    Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                        UserTextBlockView(block(status = "failed"), modifier = Modifier.fillMaxSize().padding(top = 100.dp))
                    }
                }
            }
        }
        val words = compose.onNodeWithTag("user-send-words", useUnmergedTree = true)
        words.assertIsDisplayed().assertContentDescriptionEquals("Not sent")
        compose.runOnIdle { reasons.value = mapOf("l-1" to "Failed to fetch") }
        words.assertIsDisplayed().assertContentDescriptionEquals("Not sent · Failed to fetch")
        compose.onNodeWithTag("send-retry", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("l-1"), session.retried)
        compose.onNodeWithTag("pending-row-edit", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("l-1"), session.edited)
        compose.onNodeWithTag("pending-row-cancel", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("l-1"), session.dropped)
    }
}
