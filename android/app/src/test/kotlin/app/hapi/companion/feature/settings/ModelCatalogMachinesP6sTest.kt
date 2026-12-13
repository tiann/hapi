package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogLastReadError
import app.hapi.protocol.wire.ModelCatalogReachabilityView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.ProbeModelSourceResult
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * P6s D: the model page's machine rows (web `ModelCatalogMachines.tsx`).
 *
 * - A read that failed says when and why, the why in the page's words by the
 *   hub's code, and the code itself for one this build has not learned.
 * - A refusal that is not a failure — the machine's runner is not back yet — is a
 *   note under the row; everything else is an error. They are not the same
 *   sentence in the same place, and the note goes once the machine has been tried
 *   again.
 * - A machine that is away is forgotten like one the hub no longer knows.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class ModelCatalogMachinesP6sTest {
    @get:Rule val compose = createComposeRule()

    private val machine = ModelCatalogMachineStatus(
        machineId = "m-home",
        name = "Home",
        online = true,
        capable = true,
        collectedAt = 1_700_000_000_000L,
        lastReadError = ModelCatalogLastReadError(at = 1_700_000_100_000L, code = "timeout"),
        claude = ModelCatalogMachineAgentView(status = "managed"),
        dsh = ModelCatalogMachineAgentView(status = "routes"),
    )

    private var forgotten = mutableListOf<String>()
    private var probes = mutableListOf<String>()

    private fun mount(machines: List<ModelCatalogMachineStatus>, note: MachineNote? = null, error: Pair<String, String>? = null) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SettingsModelsContent(
                        state = ModelCatalogScreenState(
                            loading = false,
                            status = ModelCatalogStatusResponse(
                                disabled = false,
                                catalog = app.hapi.protocol.wire.ModelCatalogSnapshot(),
                                machines = machines,
                            ),
                            machineNote = note,
                            machineError = error,
                        ),
                        onBack = {},
                        onRetry = {},
                        onToggleModelShown = { _, _ -> },
                        onToggleManyShown = { _, _ -> },
                        onRenameSource = { _, _ -> },
                        onSetSourceAddress = { _, _ -> },
                        onSetSourceFastModel = { _, _ -> },
                        onSetSourceContext1m = { _, _ -> },
                        onDiscoverSource = {},
                        onDeleteSource = {},
                        onAddModel = { _, _, _ -> },
                        onRenameModel = { _, _ -> },
                        onDeleteModel = {},
                        onRecollectMachine = { probes += it },
                        onRecollectAll = {},
                        onProbeMachine = { probes += it },
                        onForgetMachine = { forgotten += it },
                        onAcknowledgeUnreadable = {},
                        onDisableCatalog = {},
                        onSelectCallsMachine = {},
                        onRefreshCalls = {},
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `a failed read says when and why, in the page's words`() {
        mount(listOf(machine))

        // The reason is the hub's code in this app's language; the moment is the page's own clock (the test asserts the
        // sentence, not the zone the runner happens to be in).
        compose.onNodeWithTag("machine-last-read-failed-m-home").assertExists()
        compose.onNodeWithText("failed: the machine did not answer in time.", substring = true).assertExists()
        compose.onNodeWithText("The last read (", substring = true).assertExists()
    }

    @Test
    fun `a code this build has not learned is shown as the code`() {
        val unknown = machine.copy(lastReadError = ModelCatalogLastReadError(at = 1_700_000_100_000L, code = "a-code-from-the-future"))
        mount(listOf(unknown))

        compose.onNodeWithText("failed: a-code-from-the-future.", substring = true).assertExists()
        // Never translated into a guess at what it might have meant.
        compose.onNodeWithText("the machine did not answer in time", substring = true).assertDoesNotExist()
    }

    @Test
    fun `a machine that is away can be forgotten, like one the hub no longer knows`() {
        val away = machine.copy(online = false)
        mount(listOf(away))

        // The action is the button's own, whatever the row's position in the scrolled page (the page is long, and a
        // click is dispatched at the node's centre — a test that scrolls is testing the scroll).
        compose.onNodeWithTag("machine-forget-m-home").assertIsEnabled()
            .performSemanticsAction(SemanticsActions.OnClick)
        compose.waitForIdle()
        assertEquals(listOf("m-home"), forgotten)
    }

    @Test
    fun `a machine that is up is not offered to be forgotten`() {
        mount(listOf(machine))

        compose.onNodeWithTag("machine-forget-m-home").assertDoesNotExist()
    }

    @Test
    fun `a runner that is not back yet is a note, not an error`() {
        mount(listOf(machine), note = MachineNote(machineId = "m-home", lastTriedAt = 5L))

        compose.onNodeWithTag("machine-note-m-home").assertExists()
        compose.onNodeWithText(
            "That machine's runner is not connected yet; its gateways are tried again on their own as soon as it is. Nothing was marked as unreachable.",
        ).assertExists()
        compose.onNodeWithTag("machine-error-m-home").assertDoesNotExist()
    }

    @Test
    fun `a failure keeps its row and is not drawn as a note`() {
        mount(listOf(machine), error = "m-home" to "Asking the machine did not work")

        compose.onNodeWithTag("machine-error-m-home").assertExists()
        compose.onNodeWithTag("machine-note-m-home").assertDoesNotExist()
    }

    @Test
    fun `the hub's code decides note or error, and a later check expires the note`() {
        val notYet = machineActionOutcome(ApiError(409, code = MACHINE_HANDLERS_NOT_REGISTERED), "fallback")
        val other = machineActionOutcome(ApiError(400, code = "job_changed", body = """{"error":"the hub refused"}"""), "fallback")
        val silent = machineActionOutcome(RuntimeException("socket closed"), "Asking the machine did not work")

        assertTrue(notYet is MachineActionOutcome.NotYetConnected)
        assertEquals(MachineActionOutcome.Error("the hub refused"), other)
        assertEquals(MachineActionOutcome.Error("Asking the machine did not work"), silent)

        // The note is true against the machine's last gateway check: a later `checkedAt` means the hub tried again.
        val checkedAt = 1_700_000_000_000L
        val untouched = machine.copy(
            reachability = mapOf(
                "src_1" to ModelCatalogReachabilityView(
                    claude = ProbeModelSourceResult(state = "ok"),
                    dsh = ProbeModelSourceResult(state = "ok"),
                    checkedAt = checkedAt,
                ),
            ),
        )
        val triedAgain = untouched.copy(
            reachability = mapOf(
                "src_1" to ModelCatalogReachabilityView(
                    claude = ProbeModelSourceResult(state = "ok"),
                    dsh = ProbeModelSourceResult(state = "ok"),
                    checkedAt = checkedAt + 1,
                ),
            ),
        )

        assertEquals(checkedAt, machineLastTriedAt(untouched))
        assertEquals(checkedAt + 1, machineLastTriedAt(triedAgain))
        assertEquals(-1L, machineLastTriedAt(machine))
    }
}
