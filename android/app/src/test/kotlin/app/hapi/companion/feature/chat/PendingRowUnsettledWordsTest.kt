package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The pending panel's row wordings (web `WaitingRow`): what is still
 * unsettled about a delivery is said in place of where it stands — a
 * compaction, a dispatch being confirmed, or an outcome to resolve — and a
 * prompt a task inserted is marked and offered Skip, not Cancel.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class PendingRowUnsettledWordsTest {
    @get:Rule val compose = createComposeRule()

    private fun mount(row: QueuedRowUi) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    WaitingRow(
                        row = row,
                        position = 1,
                        onSteer = {},
                        onDeliverNow = {},
                        onRetry = {},
                        onEdit = {},
                        onCancel = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    private fun row(
        waitingForCompaction: Boolean = false,
        deliveryPending: Boolean = false,
        indeterminate: Boolean = false,
        fromTask: Boolean = false,
    ) = QueuedRowUi(
        id = "m", localId = "l", text = "Fix the flaky test", attachmentNames = emptyList(), scheduledAt = null,
        canAct = true, canSteer = false, indeterminate = indeterminate,
        waitingForCompaction = waitingForCompaction, deliveryPending = deliveryPending, fromTask = fromTask,
    )

    @Test
    fun `a compaction holds the row, and says so instead of where it stands`() {
        mount(row(waitingForCompaction = true))
        compose.onNodeWithText("Compacting context — waiting for message acceptance").assertExists()
        // The settled words stay away while the row is unsettled.
        compose.onNodeWithText("Delivery outcome unknown — retry or cancel explicitly").assertDoesNotExist()
        compose.onNodeWithText("Queued · waiting for the agent").assertDoesNotExist()
    }

    @Test
    fun `requesting a steer disables actions on the target row`() {
        mount(row().copy(steerPending = true, canSteer = true))
        compose.onNodeWithText("Requesting delivery…").assertExists()
        compose.onNodeWithTag("send-spinner", useUnmergedTree = true).assertExists()
        compose.onNodeWithTag("pending-row-steer").assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-edit").assertIsNotEnabled()
        compose.onNodeWithTag("pending-row-cancel").assertIsNotEnabled()
    }

    @Test
    fun `a dispatch under way waits for the agent's confirmation`() {
        mount(row(deliveryPending = true).copy(steerPending = true))
        compose.onNodeWithText("Waiting for agent confirmation").assertExists()
        compose.onNodeWithText("Requesting delivery…").assertDoesNotExist()
        compose.onNodeWithText("Delivery outcome unknown — retry or cancel explicitly").assertDoesNotExist()
    }

    @Test
    fun `with none of those, the outcome is the user's to resolve`() {
        mount(row(indeterminate = true))
        compose.onNodeWithText("Delivery outcome unknown — retry or cancel explicitly").assertExists()
    }

    @Test
    fun `a prompt a task inserted is marked and offered Skip, not Cancel`() {
        mount(row(fromTask = true))
        compose.onNodeWithTag("pending-row-from-task").assertExists()
        compose.onNodeWithText("From task").assertExists()
        compose.onNodeWithContentDescription("Skip this message").assertExists()
        compose.onNodeWithContentDescription("Cancel message").assertDoesNotExist()
    }

    @Test
    fun `an ordinary row keeps the clock and its place in the line`() {
        mount(row())
        compose.onNodeWithText("Queued · waiting for the agent").assertExists()
        compose.onNodeWithText("Compacting context — waiting for message acceptance").assertDoesNotExist()
        compose.onNodeWithContentDescription("Cancel message").assertExists()
    }
}
