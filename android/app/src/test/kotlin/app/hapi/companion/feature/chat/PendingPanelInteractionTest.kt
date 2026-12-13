package app.hapi.companion.feature.chat

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.SideEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.click
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertContentDescriptionEquals
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import app.hapi.companion.ui.theme.HapiTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * What a finger does to the pending panel (web `PendingPanelHost`): the tab
 * opens the sheet, the sheet's scrim, its ✕ and the back key close it, and
 * its rows reach the session with the message they stand for.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class PendingPanelInteractionTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    private class Session {
        val edited = mutableListOf<String>()
        val cancelled = mutableListOf<String>()
        val steered = mutableListOf<String>()
        val deliveredNow = mutableListOf<String>()
        val retried = mutableListOf<String>()
    }

    private class Panel(initial: List<QueuedRowUi>) {
        var rows by mutableStateOf(initial)
        var open by mutableStateOf(false)
        val opens = mutableListOf<Boolean>()
    }

    private val now = 1_797_000_000_000L

    private fun mount(panel: Panel, session: Session = Session(),
                      composerHeight: () -> androidx.compose.ui.unit.Dp = { 130.dp }, onComposed: () -> Unit = {}) {
        compose.setContent {
            SideEffect(onComposed)
            HapiTheme(dynamicColor = false) {
                Surface(color = MaterialTheme.colorScheme.background, modifier = Modifier.fillMaxSize()) {
                    Box(Modifier.fillMaxSize()) {
                        PendingPanelHost(
                            rows = panel.rows,
                            open = panel.open,
                            onOpenChange = { panel.opens += it; panel.open = it },
                            onSteer = { session.steered += it },
                            onDeliverNow = { session.deliveredNow += it },
                            onRetry = { session.retried += it },
                            onEdit = { session.edited += it },
                            onCancel = { session.cancelled += it },
                            composerHeight = { composerHeight() },
                            modifier = Modifier.fillMaxSize(),
                            now = { now },
                        )
                    }
                }
            }
        }
        compose.waitForIdle()
    }

    private fun row(
        id: String,
        canAct: Boolean = true,
        canSteer: Boolean = false,
        canDeliverNow: Boolean = false,
        indeterminate: Boolean = false,
    ) = QueuedRowUi(
        id = id, localId = id, text = "message $id", attachmentNames = emptyList(), scheduledAt = null,
        canAct = canAct, canSteer = canSteer, canDeliverNow = canDeliverNow, indeterminate = indeterminate,
    )

    @Test
    fun `composer growth moves the tab by half the growth without recomposing the host`() {
        var height by mutableStateOf(130.dp)
        var composed = 0
        mount(Panel(listOf(row("a"))), composerHeight = { height }, onComposed = { composed++ })
        val tab = compose.onNodeWithTag("pending-tab")
        val before = tab.fetchSemanticsNode().boundsInRoot.top
        val count = compose.runOnIdle { composed }
        compose.runOnIdle { height = 210.dp }
        val after = tab.fetchSemanticsNode().boundsInRoot.top
        val density = compose.density.density
        assertEquals(40f * density, before - after, 1f)
        assertEquals(count, compose.runOnIdle { composed })
    }

    @Test
    fun `the tab opens the sheet and its scrim its close button and the back key close it`() {
        val panel = Panel(listOf(row("a"), row("b")))
        mount(panel)
        compose.onNodeWithTag("pending-tab").assertExists()
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()

        compose.onNodeWithTag("pending-tab").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("pending-panel").assertExists()
        // Open, the tab is not drawn beside the sheet.
        compose.onNodeWithTag("pending-tab").assertDoesNotExist()
        assertEquals(listOf(true), panel.opens)

        // The scrim is the strip the sheet leaves at the left: a press there, not at its covered centre.
        compose.onNodeWithTag("thread-side-panel-scrim").performTouchInput { click(Offset(20f, 400f)) }
        compose.waitForIdle()
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()
        compose.onNodeWithTag("pending-tab").assertExists()

        compose.onNodeWithTag("pending-tab").performClick()
        compose.onNodeWithTag("thread-side-panel-close").performClick()
        compose.waitForIdle()
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()

        compose.onNodeWithTag("pending-tab").performClick()
        compose.waitForIdle()
        compose.activity.onBackPressedDispatcher.onBackPressed()
        compose.waitForIdle()
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()
        compose.onNodeWithTag("pending-tab").assertExists()
        assertEquals(listOf(true, false, true, false, true, false), panel.opens)
    }

    @Test
    fun `edit hands the message back and closes the sheet the others reach the session and leave it open`() {
        val panel = Panel(listOf(row("a", canSteer = true), row("b")))
        val session = Session()
        mount(panel, session)
        compose.onNodeWithTag("pending-tab").performClick()
        compose.onNodeWithTag("pending-row-steer", useUnmergedTree = true).performClick()
        compose.onAllNodesWithTag("pending-row-cancel", useUnmergedTree = true)[0].performClick()
        compose.waitForIdle()
        assertEquals(listOf("a"), session.steered)
        assertEquals(listOf("a"), session.cancelled)
        compose.onNodeWithTag("pending-panel").assertExists()

        compose.onAllNodesWithTag("pending-row-edit", useUnmergedTree = true)[1].performClick()
        compose.waitForIdle()
        assertEquals(listOf("b"), session.edited)
        // The text is in the composer now: the user is done with the panel (web `onEdit`).
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()
    }

    @Test
    fun `a row the hub has not echoed yet has its buttons disabled and an uncertain delivery offers a retry not a steer`() {
        val panel = Panel(listOf(row("sending", canAct = false, canSteer = true), row("lost", indeterminate = true)))
        val session = Session()
        mount(panel, session)
        compose.onNodeWithTag("pending-tab").performClick()
        // Its steer is offered but cannot run before the echo; so for edit and cancel.
        compose.onNodeWithTag("pending-row-steer", useUnmergedTree = true).assertIsEnabled()
        compose.onAllNodesWithTag("pending-row-edit", useUnmergedTree = true)[0].assertIsNotEnabled()
        compose.onAllNodesWithTag("pending-row-cancel", useUnmergedTree = true)[0].assertIsNotEnabled()
        // Nothing to act on yet: the press does nothing.
        compose.onAllNodesWithTag("pending-row-cancel", useUnmergedTree = true)[0].performClick()
        compose.waitForIdle()
        assertTrue(session.cancelled.isEmpty())

        compose.onNodeWithTag("pending-row-retry", useUnmergedTree = true).performClick()
        compose.waitForIdle()
        assertEquals(listOf("lost"), session.retried)
        assertEquals(1, compose.onAllNodesWithTag("pending-row-steer", useUnmergedTree = true).fetchSemanticsNodes().size)
    }

    @Test
    fun `a send whose time came and whose request is on the wire can still be taken back`() {
        // Scheduled for later, its POST is out and the hub has echoed nothing of it:
        // there is no row of it for a DELETE to find, so the pair acts here.
        val sending = QueuedRowUi(
            id = "due", localId = "due", text = "go out now", attachmentNames = emptyList(),
            scheduledAt = now + 600_000, canAct = false, canSteer = false, sending = true, canStopSend = true,
        )
        val panel = Panel(listOf(sending))
        val session = Session()
        mount(panel, session)
        compose.onNodeWithTag("pending-tab").performClick()

        compose.onAllNodesWithTag("pending-row-edit", useUnmergedTree = true)[0].assertIsEnabled()
        val cancel = compose.onAllNodesWithTag("pending-row-cancel", useUnmergedTree = true)[0]
        cancel.assertIsEnabled()
        // Web `cancelLabel`: a send still on this device is stopped, not cancelled.
        cancel.assertContentDescriptionEquals("Cancel sending").performClick()
        compose.waitForIdle()
        assertEquals(listOf("due"), session.cancelled)
        // The sheet stays: the row is the chat's until the hub says what became of it.
        compose.onNodeWithTag("pending-panel").assertExists()
    }

    @Test
    fun `a message that carries files cannot be taken back into the composer`() {
        val sending = QueuedRowUi(
            id = "files", localId = "files", text = "with a picture", attachmentNames = listOf("a.png"),
            scheduledAt = now + 600_000, canAct = false, canSteer = false, sending = true, canStopSend = true,
        )
        val panel = Panel(listOf(sending))
        mount(panel)
        compose.onNodeWithTag("pending-tab").performClick()
        // Web `canEdit`: only its text could go back, so it offers none — but it can be dropped.
        compose.onAllNodesWithTag("pending-row-edit", useUnmergedTree = true)[0].assertIsNotEnabled()
        compose.onAllNodesWithTag("pending-row-cancel", useUnmergedTree = true)[0].assertIsEnabled()
    }

    @Test
    fun `a row nothing is running for offers send now where a steerable one offers steer`() {
        val panel = Panel(listOf(row("stranded", canDeliverNow = true), row("stranded too", canDeliverNow = true)))
        val session = Session()
        mount(panel, session)
        compose.onNodeWithTag("pending-tab").performClick()
        // Nothing is running to deliver into: no ⚡, and ↑ before the ✎ and the ✕.
        compose.onAllNodesWithTag("pending-row-steer", useUnmergedTree = true).assertCountEquals(0)
        compose.onAllNodesWithTag("pending-row-retry", useUnmergedTree = true).assertCountEquals(0)
        val sendNow = compose.onAllNodesWithTag("pending-row-deliver-now", useUnmergedTree = true)
        sendNow.assertCountEquals(2)
        sendNow[1].performClick()
        compose.waitForIdle()
        assertEquals(listOf("stranded too"), session.deliveredNow)
        // The row waits for the agent's answer; the sheet stays.
        compose.onNodeWithTag("pending-panel").assertExists()
    }

    @Test
    fun `nothing waiting means no tab and when the last row goes the sheet closes itself`() {
        val panel = Panel(emptyList())
        mount(panel)
        compose.onNodeWithTag("pending-tab").assertDoesNotExist()
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()

        panel.rows = listOf(row("a"))
        compose.waitForIdle()
        compose.onNodeWithTag("pending-tab").performClick()
        compose.onNodeWithTag("pending-panel").assertExists()

        panel.rows = emptyList()
        compose.waitForIdle()
        compose.onNodeWithTag("pending-panel").assertDoesNotExist()
        compose.onNodeWithTag("pending-tab").assertDoesNotExist()
        assertEquals(listOf(true, false), panel.opens)
    }
}
