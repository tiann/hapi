package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.data.api.ModelCatalogApi
import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogReachabilityView
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.ProbeModelSourceResult
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6s D, in the page's state: a refusal that is not a failure is a note under the
 * machine's row, and it goes once the hub has tried that machine again.
 *
 * The note is true against the machine's last gateway check (`checkedAt`): the
 * moment the status shows a later one, the hub has tried the machine since the
 * note was raised, and keeping it would say "its runner is not back yet" about a
 * machine it just reached.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ModelCatalogViewModelP6sTest {

    private class ScriptedApi : ModelCatalogApi {
        var status = statusOf(checkedAt = 100L)
        /** What one machine's recollect answers, or throws. */
        var recollect: (String) -> ModelCatalogStatusResponse = { status }
        var forget: (String) -> ModelCatalogStatusResponse = { id -> status.copy(machines = status.machines.filterNot { m -> m.machineId == id }) }
        val forgotten = mutableListOf<String>()

        override suspend fun getModelCatalog(): ModelCatalogStatusResponse = status
        override suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse = ModelCallAuditResponse()
        override suspend fun recollectModelCatalogMachine(machineId: String): ModelCatalogStatusResponse = recollect(machineId)
        override suspend fun deleteModelCatalogMachine(machineId: String): ModelCatalogStatusResponse {
            forgotten += machineId
            status = status.copy(machines = status.machines.filterNot { it.machineId == machineId })
            return status
        }

        // Not exercised here: one machine's read, one machine's forget.
        override suspend fun updateModelCatalogSource(sourceId: String, request: UpdateModelCatalogSourceRequest) = status
        override suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest) = status
        override suspend fun updateModelCatalogModel(modelId: String, request: UpdateModelCatalogModelRequest) = status
        override suspend fun setModelCatalogModelsShown(request: SetModelCatalogModelsShownRequest) = status
        override suspend fun discoverModelCatalogSource(sourceId: String) = status
        override suspend fun recollectModelCatalog() = status
        override suspend fun probeModelCatalogMachine(machineId: String) = status
        override suspend fun deleteModelCatalogSource(sourceId: String) = status
        override suspend fun acknowledgeModelCatalogUnreadable() = status
        override suspend fun deleteModelCatalogModel(modelId: String) = status
        override suspend fun deleteModelCatalog() = status
    }

    private fun TestScope.viewModel(api: ScriptedApi) = ModelCatalogViewModel(api, backgroundScope)

    @Test
    fun `a runner that is not back yet is a note, and it goes once the machine is tried again`() = runTest {
        val api = ScriptedApi()
        val model = viewModel(api)
        runCurrent()

        api.recollect = { throw ApiError(409, code = "handlers-not-registered") }
        model.recollectMachine("m-home")
        runCurrent()

        assertEquals(100L, model.state.value.machineNote?.lastTriedAt)
        assertNull(model.state.value.machineError, "not a failure")

        // The hub has tried the machine again: the status shows a later check, and the note is no longer true.
        api.status = statusOf(checkedAt = 200L)
        api.recollect = { api.status }
        model.recollectMachine("m-home")
        runCurrent()

        assertNull(model.state.value.machineNote)
    }

    @Test
    fun `a note outlives an unrelated refresh only until that machine is checked again`() = runTest {
        val api = ScriptedApi()
        val model = viewModel(api)
        runCurrent()
        api.recollect = { throw ApiError(409, code = "handlers-not-registered") }
        model.recollectMachine("m-home")
        runCurrent()
        assertEquals(100L, model.state.value.machineNote?.lastTriedAt)

        // A plain read of the page, with the same check moment: nothing has changed about the machine.
        model.refreshNow()
        runCurrent()
        assertEquals(100L, model.state.value.machineNote?.lastTriedAt)

        // A plain read that shows a later check: the hub reached the machine since, and the note goes.
        api.status = statusOf(checkedAt = 300L)
        model.refreshNow()
        runCurrent()
        assertNull(model.state.value.machineNote)
    }

    @Test
    fun `every other refusal is an error under the row`() = runTest {
        val api = ScriptedApi()
        val model = viewModel(api)
        runCurrent()

        api.recollect = { throw ApiError(400, body = """{"error":"the machine said no"}""") }
        model.recollectMachine("m-home")
        runCurrent()

        assertEquals("m-home" to "the machine said no", model.state.value.machineError)
        assertNull(model.state.value.machineNote)
    }

    @Test
    fun `forgetting a machine that is away drops its row and its note`() = runTest {
        val api = ScriptedApi()
        api.status = statusOf(checkedAt = 100L, online = false)
        val model = viewModel(api)
        runCurrent()
        api.recollect = { throw ApiError(409, code = "handlers-not-registered") }
        model.recollectMachine("m-home")
        runCurrent()
        assertEquals("m-home", model.state.value.machineNote?.machineId)

        model.forgetMachine("m-home")
        runCurrent()

        assertEquals(listOf("m-home"), api.forgotten)
        assertNull(model.state.value.machineNote)
        assertEquals(emptyList(), model.state.value.status?.machines)
    }
}

private fun machine(checkedAt: Long, online: Boolean = true) = ModelCatalogMachineStatus(
    machineId = "m-home",
    name = "Home",
    online = online,
    capable = true,
    collectedAt = 1L,
    claude = ModelCatalogMachineAgentView(status = "managed"),
    dsh = ModelCatalogMachineAgentView(status = "routes"),
    reachability = mapOf(
        "src_1" to ModelCatalogReachabilityView(
            claude = ProbeModelSourceResult(state = "ok"),
            dsh = ProbeModelSourceResult(state = "ok"),
            checkedAt = checkedAt,
        ),
    ),
)

private fun statusOf(checkedAt: Long, online: Boolean = true) = ModelCatalogStatusResponse(
    disabled = false,
    catalog = ModelCatalogSnapshot(),
    machines = listOf(machine(checkedAt, online)),
)
