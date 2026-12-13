package app.hapi.companion.feature.settings

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.data.api.ModelCatalogApi
import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCallAuditRow
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineHolds
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogSourceClaude
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

private class FakeModelCatalogApi(
    var status: ModelCatalogStatusResponse = sampleStatus(),
    var calls: ModelCallAuditResponse = ModelCallAuditResponse(
        retainedDays = 7,
        calls = listOf(
            ModelCallAuditRow(
                at = 1_700_000_000_000L,
                gateway = "Primary",
                model = "claude-sonnet-4",
                caller = "Office",
                provider = "Home",
                end = "ok",
                status = 200,
                ms = 420L,
            ),
        ),
    ),
) : ModelCatalogApi {
    var lastShownRequest: SetModelCatalogModelsShownRequest? = null
    var lastDiscoveredSourceId: String? = null
    var lastRecollectedMachineId: String? = null
    var disabledCalled: Boolean = false
    var recollectAllCalls: Int = 0
    var recollectAllResult: suspend () -> ModelCatalogStatusResponse = { status }

    override suspend fun getModelCatalog(): ModelCatalogStatusResponse = status
    override suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse = calls
    override suspend fun updateModelCatalogSource(sourceId: String, request: UpdateModelCatalogSourceRequest): ModelCatalogStatusResponse = status
    override suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest): ModelCatalogStatusResponse = status
    override suspend fun updateModelCatalogModel(modelId: String, request: UpdateModelCatalogModelRequest): ModelCatalogStatusResponse = status
    override suspend fun setModelCatalogModelsShown(request: SetModelCatalogModelsShownRequest): ModelCatalogStatusResponse {
        lastShownRequest = request
        val ids = request.ids.toSet()
        status = status.copy(
            catalog = status.catalog?.copy(
                models = status.catalog!!.models.map { m ->
                    if (m.id in ids) m.copy(shownInPicker = request.shown, tickChosen = true) else m
                },
            ),
        )
        return status
    }

    override suspend fun discoverModelCatalogSource(sourceId: String): ModelCatalogStatusResponse {
        lastDiscoveredSourceId = sourceId
        return status
    }

    override suspend fun recollectModelCatalog(): ModelCatalogStatusResponse {
        recollectAllCalls++
        return recollectAllResult()
    }

    override suspend fun recollectModelCatalogMachine(machineId: String): ModelCatalogStatusResponse {
        lastRecollectedMachineId = machineId
        return status
    }

    override suspend fun probeModelCatalogMachine(machineId: String): ModelCatalogStatusResponse = status
    override suspend fun deleteModelCatalogSource(sourceId: String): ModelCatalogStatusResponse = status
    override suspend fun deleteModelCatalogMachine(machineId: String): ModelCatalogStatusResponse = status
    override suspend fun acknowledgeModelCatalogUnreadable(): ModelCatalogStatusResponse = status
    override suspend fun deleteModelCatalogModel(modelId: String): ModelCatalogStatusResponse = status
    override suspend fun deleteModelCatalog(): ModelCatalogStatusResponse {
        disabledCalled = true
        status = ModelCatalogStatusResponse(disabled = true, unreadable = false, catalog = null, machines = status.machines)
        return status
    }
}

private fun sampleStatus(): ModelCatalogStatusResponse = ModelCatalogStatusResponse(
    disabled = false,
    broken = null,
    unreadable = false,
    catalog = ModelCatalogSnapshot(
        revision = 3L,
        updatedAt = 1_700_000_000_000L,
        sources = listOf(
            ModelCatalogSourceView(
                id = "src_11111111",
                name = "Primary Gateway",
                baseUrl = "https://llm.example.test/v1",
                claude = ModelCatalogSourceClaude(authEnvName = "ANTHROPIC_AUTH_TOKEN", fastModel = "haiku", context1m = false),
            ),
        ),
        models = listOf(
            ModelCatalogModel(
                id = "m_aaaaaaaa",
                sourceId = "src_11111111",
                model = "claude-sonnet-4",
                name = "Claude Sonnet 4",
                agents = listOf("claude"),
                shownInPicker = true,
            ),
        ),
    ),
    machines = listOf(
        ModelCatalogMachineStatus(
            machineId = "mach-home",
            name = "Home Mac",
            online = true,
            capable = true,
            collectedAt = 1_700_000_000_000L,
            relayConnected = true,
            claude = ModelCatalogMachineAgentView("managed"),
            dsh = ModelCatalogMachineAgentView("routes"),
            holds = ModelCatalogMachineHolds(claude = "src_11111111", dsh = emptyList()),
        ),
    ),
)

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w412dp-h915dp-xxhdpi")
class ModelCatalogTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun `viewmodel loads status toggles shown model discovers gateway and loads calls`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val api = FakeModelCatalogApi()
        val vm = ModelCatalogViewModel(api, backgroundScope, loadOnInit = true)

        assertFalse(vm.state.value.loading)
        assertNotNull(vm.state.value.status?.catalog)
        assertEquals("mach-home", vm.state.value.selectedCallsMachineId)

        vm.toggleModelShown("m_aaaaaaaa", false)
        assertEquals(SetModelCatalogModelsShownRequest(listOf("m_aaaaaaaa"), false), api.lastShownRequest)
        assertFalse(vm.state.value.status!!.catalog!!.models.first().shownInPicker)

        vm.discoverSource("src_11111111")
        assertEquals("src_11111111", api.lastDiscoveredSourceId)

        vm.recollectMachine("mach-home")
        assertEquals("mach-home", api.lastRecollectedMachineId)

        vm.loadCalls("mach-home")
        assertEquals(1, vm.state.value.callsByMachine["mach-home"]?.response?.calls?.size)

        api.recollectAllResult = { api.status.copy(catalog = api.status.catalog?.copy(revision = 9L)) }
        vm.recollectAll()
        assertEquals(1, api.recollectAllCalls)
        assertEquals(9L, vm.state.value.status?.catalog?.revision)
        assertFalse(vm.state.value.recollectingAll)
        Unit
    }

    @Test
    fun `recollectAll reads every machine and stays busy until the fleet answers`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val api = FakeModelCatalogApi()
        val vm = ModelCatalogViewModel(api, backgroundScope, loadOnInit = true)
        val release = CompletableDeferred<Unit>()
        api.recollectAllResult = {
            release.await()
            api.status.copy(catalog = api.status.catalog?.copy(revision = 9L))
        }

        vm.recollectAll()
        assertEquals(1, api.recollectAllCalls)
        assertTrue(vm.state.value.recollectingAll, "the page reads as pending while the machines answer")
        assertNull(vm.state.value.recollectAllError)
        // A second press while the fleet is answering is not a second read.
        vm.recollectAll()
        assertEquals(1, api.recollectAllCalls)

        release.complete(Unit)
        assertEquals(9L, vm.state.value.status?.catalog?.revision)
        assertFalse(vm.state.value.recollectingAll)
        assertNull(vm.state.value.recollectAllError)
    }

    @Test
    fun `recollectAll reports why the machines could not be read`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val api = FakeModelCatalogApi()
        val vm = ModelCatalogViewModel(api, backgroundScope, loadOnInit = false)
        api.recollectAllResult = { throw IOException("Collect rejected") }

        vm.recollectAll()
        assertEquals(1, api.recollectAllCalls)
        assertFalse(vm.state.value.recollectingAll)
        assertEquals("Collect rejected", vm.state.value.recollectAllError)
    }

    @Test
    fun `the page reads every machine again and shows why it could not`() {
        val api = FakeModelCatalogApi()
        val collecting = mutableStateOf(false)
        var collects = 0
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsModelsContent(
                    state = ModelCatalogScreenState(
                        loading = false,
                        status = api.status,
                        selectedCallsMachineId = "mach-home",
                        recollectingAll = collecting.value,
                        recollectAllError = "",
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
                    onRecollectMachine = {},
                    onRecollectAll = { collects++ },
                    onProbeMachine = {},
                    onForgetMachine = {},
                    onAcknowledgeUnreadable = {},
                    onDisableCatalog = {},
                    onSelectCallsMachine = {},
                    onRefreshCalls = {},
                )
            }
        }

        composeRule.onNodeWithTag("models-collect-all").performScrollTo().assertIsDisplayed().performClick()
        assertEquals(1, collects)
        composeRule.onNodeWithTag("models-collect-all-error").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Reading the machines again did not work").assertIsDisplayed()

        // While the fleet answers, the button says so and takes no second press.
        collecting.value = true
        composeRule.waitForIdle()
        composeRule.onNodeWithText("Reading…").assertIsDisplayed()
        composeRule.onNodeWithTag("models-collect-all").assertIsNotEnabled()
    }

    @Test
    fun `screen renders gateway models machine and triggers disable confirmation`() {
        val api = FakeModelCatalogApi()
        var disabled = false
        composeRule.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsModelsContent(
                    state = ModelCatalogScreenState(
                        loading = false,
                        status = api.status,
                        selectedCallsMachineId = "mach-home",
                        callsByMachine = mapOf("mach-home" to ModelCallsAuditState(loading = false, response = api.calls)),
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
                    onRecollectMachine = {},
                    onRecollectAll = {},
                    onProbeMachine = {},
                    onForgetMachine = {},
                    onAcknowledgeUnreadable = {},
                    onDisableCatalog = { disabled = true },
                    onSelectCallsMachine = {},
                    onRefreshCalls = {},
                )
            }
        }

        composeRule.onNodeWithText("Primary Gateway").assertIsDisplayed()
        composeRule.onNodeWithText("Claude Sonnet 4").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Home Mac").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("models-disable-button").performScrollTo().performClick()
        composeRule.onNodeWithText("Turn off the shared model catalog? Machines will answer with their own model lists again.").assertIsDisplayed()
        composeRule.onAllNodesWithText("Turn off")[1].performClick()
        composeRule.waitForIdle()
        assertTrue(disabled)
    }
}
