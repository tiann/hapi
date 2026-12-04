package app.hapi.companion.feature.settings

import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.store.MachineListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachineMetadata
import app.hapi.protocol.wire.SyncEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

private class SnapshotMachineStore(initial: List<Machine>) : MachineListStore {
    override val machines: StateFlow<List<Machine>> = MutableStateFlow(initial)
    val live = MutableStateFlow(true)
    override val isLive: StateFlow<Boolean> = live

    override suspend fun refresh() {}
    override fun scheduleRefresh() {}
    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {}
}

private class NoopRenameGateway : RenameMachineGateway {
    override suspend fun rename(machineId: String, displayName: String) {}
}

private fun screenMachine(id: String, host: String, displayName: String? = null): Machine = Machine(
    id = id,
    namespace = "default",
    seq = 1,
    createdAt = 1,
    updatedAt = 1,
    active = true,
    activeAt = 1,
    metadata = MachineMetadata(
        host = host,
        platform = "linux",
        happyCliVersion = "1.0.0",
        displayName = displayName,
    ),
    metadataVersion = 1,
    runnerState = null,
    runnerStateVersion = 1,
)

/**
 * The machines screen against a store that cold-started from its snapshot
 * while the hub is unreachable: the rows are still listed (a stale list beats
 * none — other screens rely on it), but the "Online" badge is only drawn once
 * the hub has told this process about its machines, because the snapshot's
 * `active` flags are as old as the last run.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-w412dp-h915dp-xxhdpi")
class MachinesScreenTest {
    @get:Rule val compose = createComposeRule()

    @Test
    fun `snapshot rows carry no online badge until the hub has answered`() {
        val store = SnapshotMachineStore(
            listOf(screenMachine("m1", host = "devbox.local"), screenMachine("m2", host = "server"))
        )
        store.live.value = false
        val viewModel = MachinesViewModel(
            machineStore = store,
            renameGateway = NoopRenameGateway(),
            scope = CoroutineScope(SupervisorJob() + Dispatchers.Main),
        )
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                MachinesScreen(viewModel = viewModel, onBack = {})
            }
        }

        // Still listed, just without a presence claim.
        compose.onNodeWithText("devbox.local").assertIsDisplayed()
        compose.onNodeWithText("server").assertIsDisplayed()
        compose.onAllNodesWithText("Online").assertCountEquals(0)

        compose.runOnIdle { store.live.value = true }
        compose.onAllNodesWithText("Online").assertCountEquals(2)
    }
}
