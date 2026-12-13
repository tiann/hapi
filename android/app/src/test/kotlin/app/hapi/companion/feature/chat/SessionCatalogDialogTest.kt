package app.hapi.companion.feature.chat

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.isToggleable
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ModelCatalogApi
import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The catalog a model row's "Show more models…" opens inside the conversation
 * (P6r, web `AssistantChat/ModelCatalogDialog.tsx`): the gateways' rows for the
 * session's own agent, a tick that writes the hub's catalog and asks this
 * page's picker for its rows again — never the settings page — and a list that
 * only the hub's owner can change.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h915dp-xxhdpi")
class SessionCatalogDialogTest {
    @get:Rule val compose = createComposeRule()

    private val home = ModelCatalogSourceView(id = "src_home001", name = "Home", baseUrl = "https://home.example")
    private val work = ModelCatalogSourceView(id = "src_work001", name = "Work", baseUrl = "https://work.example")

    private fun model(
        id: String,
        sourceId: String,
        name: String,
        agents: List<String>,
        shown: Boolean,
    ) = ModelCatalogModel(
        id = id,
        sourceId = sourceId,
        model = name,
        name = name,
        agents = agents,
        shownInPicker = shown,
    )

    private fun status(models: List<ModelCatalogModel>): ModelCatalogStatusResponse = ModelCatalogStatusResponse(
        catalog = ModelCatalogSnapshot(
            revision = 3,
            updatedAt = 0,
            sources = listOf(home, work),
            models = models,
        ),
        machines = emptyList<ModelCatalogMachineStatus>(),
    )

    private val rows = listOf(
        model("m1", "src_home001", "glm-5.4", listOf("claude"), shown = true),
        model("m2", "src_home001", "qwen4-max", listOf("claude"), shown = false),
        model("m3", "src_work001", "made-up-dsh", listOf("dsh"), shown = false),
        model("m4", "src_work001", "opencode-only", listOf("opencode"), shown = true),
    )

    /** The endpoints the dialog uses; the rest belong to the settings page and are never touched here. */
    private inner class FakeCatalogApi(
        var current: ModelCatalogStatusResponse = status(rows),
        private val failWrites: Boolean = false,
    ) : ModelCatalogApi {
        val writes = mutableListOf<SetModelCatalogModelsShownRequest>()

        override suspend fun getModelCatalog(): ModelCatalogStatusResponse = current

        override suspend fun setModelCatalogModelsShown(request: SetModelCatalogModelsShownRequest): ModelCatalogStatusResponse {
            writes += request
            if (failWrites) error("hub refused the tick")
            val ids = request.ids.toSet()
            current = current.let { snapshot ->
                val catalog = snapshot.catalog ?: return@let snapshot
                snapshot.copy(
                    catalog = catalog.copy(
                        models = catalog.models.map { row ->
                            if (row.id in ids) row.copy(shownInPicker = request.shown) else row
                        },
                    ),
                )
            }
            return current
        }

        override suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse = unused()
        override suspend fun updateModelCatalogSource(sourceId: String, request: UpdateModelCatalogSourceRequest) = unused()
        override suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest) = unused()
        override suspend fun updateModelCatalogModel(modelId: String, request: UpdateModelCatalogModelRequest) = unused()
        override suspend fun discoverModelCatalogSource(sourceId: String) = unused()
        override suspend fun recollectModelCatalog() = unused()
        override suspend fun recollectModelCatalogMachine(machineId: String) = unused()
        override suspend fun probeModelCatalogMachine(machineId: String) = unused()
        override suspend fun deleteModelCatalogSource(sourceId: String) = unused()
        override suspend fun deleteModelCatalogMachine(machineId: String) = unused()
        override suspend fun acknowledgeModelCatalogUnreadable() = unused()
        override suspend fun deleteModelCatalogModel(modelId: String) = unused()
        override suspend fun deleteModelCatalog() = unused()

        private fun unused(): Nothing = error("the in-chat dialog never calls this route")
    }

    // ------------------------------------------------------------- rows --

    @Test
    fun `the rows are the session's own agent's, under the gateway that carries them`() {
        val api = FakeCatalogApi()
        val gateways = sessionCatalogGateways(api.current, "claude")
        assertEquals(listOf("Home"), gateways.map { it.name })
        assertEquals(listOf("glm-5.4", "qwen4-max"), gateways.single().models.map { it.model })
        // The DSH-only and opencode-only rows are another agent's; the gateways with none of this agent's
        // rows are not drawn at all (web `ModelCatalogList`'s `agentFilter`).
        assertEquals(listOf("Work"), sessionCatalogGateways(api.current, "dsh").map { it.name })
        assertEquals(emptyList(), sessionCatalogGateways(api.current, "copilot"))
        assertEquals(emptyList(), sessionCatalogGateways(null, "claude"))
    }

    // ----------------------------------------------------- the tick writes --

    @Test
    fun `a tick writes the hub's catalog and asks the picker for its rows again`() = runTest {
        val api = FakeCatalogApi()
        var refreshed = 0
        val holder = SessionCatalogDialogState(api, this, agent = "claude", canEdit = true, onChanged = { refreshed += 1 })

        holder.loadNow()
        val before = holder.state.value
        assertEquals(1, before.gateways.size)
        assertEquals(1, before.shown)
        assertEquals(2, before.total)

        assertTrue(holder.toggleNow("m2", true))
        assertEquals(listOf(SetModelCatalogModelsShownRequest(ids = listOf("m2"), shown = true)), api.writes)
        // The rows come from the hub's answer, so the tick shows at once.
        assertEquals(2, holder.state.value.shown)
        assertEquals(true, holder.state.value.gateways.single().models.first { it.id == "m2" }.shownInPicker)
        // And the conversation's picker is asked again — the whole point of ticking in place.
        assertEquals(1, refreshed)
        assertEquals(null, holder.state.value.saveError)
    }

    @Test
    fun `a write the hub refused is said under the rows and asks the picker for nothing`() = runTest {
        val api = FakeCatalogApi(failWrites = true)
        var refreshed = 0
        val holder = SessionCatalogDialogState(api, this, agent = "claude", canEdit = true, onChanged = { refreshed += 1 })

        holder.loadNow()
        assertEquals(false, holder.toggleNow("m2", true))
        assertEquals(0, refreshed)
        assertEquals(1, holder.state.value.shown, "the list keeps what the hub last answered")
        assertTrue(holder.state.value.saveError != null)
    }

    @Test
    fun `a reader without the owner's right changes nothing`() = runTest {
        val api = FakeCatalogApi()
        var refreshed = 0
        val holder = SessionCatalogDialogState(api, this, agent = "claude", canEdit = false, onChanged = { refreshed += 1 })

        holder.loadNow()
        assertEquals(listOf("glm-5.4", "qwen4-max"), holder.state.value.gateways.single().models.map { it.model })
        assertEquals(false, holder.toggleNow("m2", true))
        holder.toggle("m2", true)
        assertEquals(emptyList(), api.writes)
        assertEquals(0, refreshed)
        assertNull(holder.state.value.saveError)
    }

    // --------------------------------------------------------- the dialog --

    private fun mount(api: ModelCatalogApi, canEdit: Boolean, refreshed: () -> Unit = {}) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                Surface {
                    SessionCatalogDialog(
                        api = api,
                        agent = "claude",
                        canEdit = canEdit,
                        onDismiss = {},
                        onCatalogChanged = refreshed,
                    )
                }
            }
        }
        compose.waitForIdle()
    }

    @Test
    fun `the dialog lists the ticked and the unticked rows, and a tap on one writes it`() {
        val api = FakeCatalogApi()
        var refreshed = 0
        mount(api, canEdit = true) { refreshed += 1 }

        compose.onNodeWithText("More models").assertIsDisplayed()
        compose.onNodeWithTag("chat-catalog-dialog").assertIsDisplayed()
        compose.onNodeWithText("Home").assertIsDisplayed()
        compose.onNodeWithTag("chat-catalog-read-only").assertDoesNotExist()
        // Two rows of this agent's; the ticked one says so.
        compose.onNodeWithTag("catalog-model-m1").assertIsDisplayed()
        compose.onNodeWithTag("catalog-model-m2").assertIsDisplayed()
        compose.onNodeWithTag("catalog-model-m3").assertDoesNotExist()
        compose.onAllNodes(isToggleable()).assertCountEquals(2)
        compose.onAllNodes(isToggleable())[0].assertIsOn()
        compose.onAllNodes(isToggleable())[1].assertIsOff()

        compose.onAllNodes(isToggleable())[1].performClick()
        compose.waitForIdle()
        assertEquals(listOf(SetModelCatalogModelsShownRequest(ids = listOf("m2"), shown = true)), api.writes)
        assertEquals(1, refreshed)
    }

    @Test
    fun `a reader who is not the owner sees the rows and cannot tick them`() {
        val api = FakeCatalogApi()
        mount(api, canEdit = false)

        compose.onNodeWithTag("chat-catalog-read-only").assertIsDisplayed()
        compose.onNodeWithText("Only the hub's owner can change this list.").assertIsDisplayed()
        compose.onNodeWithTag("catalog-model-m1").assertIsDisplayed()
        compose.onAllNodes(isToggleable()).assertCountEquals(2)
        for (node in listOf(0, 1)) compose.onAllNodes(isToggleable())[node].assertIsNotEnabled()
    }
}
