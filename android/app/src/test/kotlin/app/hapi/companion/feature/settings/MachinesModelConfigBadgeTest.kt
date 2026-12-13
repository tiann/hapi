package app.hapi.companion.feature.settings

import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertHasNoClickAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The machines page's model-config badge (web `ModelConfigBadge` +
 * `agentModelConfigLabels`): one read-only line under a machine, the state in
 * the web's words, leading to the page that manages it — and hidden where the
 * row has no state or the state has no words.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en")
class MachinesModelConfigBadgeTest {
    @get:Rule val compose = createComposeRule()

    private var opens = 0

    private fun machine(id: String = "mach-1"): Machine = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadata = MachineMetadata(host = "hal.local", platform = "darwin", happyCliVersion = "0.36.7", displayName = null),
        metadataVersion = 1,
        runnerState = null,
        runnerStateVersion = 0,
    )

    private fun mount(states: Map<String, String>, onOpen: (() -> Unit)? = null): MutableState<Map<String, String>> {
        val live = mutableStateOf(states)
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsPage(
                    title = "Machines",
                    onBack = {},
                    description = "Give your machines names of your own. Only machines that are currently online are listed.",
                ) {
                    MachineListContent(
                        machines = listOf(machine()),
                        onRename = { _, _ -> RenameOutcome.Saved },
                        modelConfigStates = live.value,
                        onOpenModelConfig = onOpen,
                    )
                }
            }
        }
        compose.waitForIdle()
        return live
    }

    @Test
    fun `every state the hub has, in the web's words`() {
        // One content; the state turns as the hub's would, by state.
        val states = mapOf(
            "inert" to "Model config: Not configured",
            "synced" to "Model config: Synced",
            "drifted" to "Model config: Drifted",
            "conflict" to "Model config: Env conflict",
            "error" to "Model config: Error",
            "pending" to "Model config: Syncing…",
            "offline" to "Model config: Offline",
            "needs-upgrade" to "Model config: Needs upgrade",
            "unsupported" to "Model config: Not supported on this machine",
        )
        val live = mount(emptyMap())
        for ((state, words) in states) {
            compose.runOnIdle { live.value = mapOf("mach-1" to state) }
            compose.waitForIdle()
            compose.onNodeWithTag("machine-model-config-badge").assertExists()
            compose.onNodeWithText(words).assertExists()
        }
    }

    @Test
    fun `no state, or one without words, draws no badge`() {
        val live = mount(emptyMap())
        compose.onNodeWithTag("machine-model-config-badge").assertDoesNotExist()
        // The web's type check refuses a value without words; this port hides it.
        compose.runOnIdle { live.value = mapOf("mach-1" to "some-future-state") }
        compose.onNodeWithTag("machine-model-config-badge").assertDoesNotExist()
    }

    @Test
    fun `the badge leads to the page that manages the configuration`() {
        mount(mapOf("mach-1" to "synced"), onOpen = { opens += 1 })
        compose.onNodeWithText("Model config: Synced").performClick()
        assertEquals(1, opens)
    }

    @Test
    fun `a badge without a way to navigate stays as information, not a dead tap`() {
        mount(mapOf("mach-1" to "synced"))
        compose.onNodeWithText("Model config: Synced").assertHasNoClickAction()
    }

    /** The mapping itself, for a caller that words its own line. */
    @Test fun unknownStatesHaveNoWords() {
        assertNull(modelConfigStateLabel("some-future-state"))
        assertEquals(R.string.settings_models_state_synced, modelConfigStateLabel("synced"))
    }
}
