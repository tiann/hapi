package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.data.api.ModelCatalogApi
import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogReachabilityView
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.ProbeModelSourceResult
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * P6v D, in the page's state: ticking a model is optimistic (web
 * `useModelCatalogMutations.setShown`). The checkbox follows the click while the
 * hub is asked, the hub's answer is what the page keeps, and a refusal puts back
 * only the flags the click changed — never the whole status the snapshot was
 * taken from, which a refresh that landed in the meantime has outgrown.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ModelCatalogToggleTest {

    private class ScriptedApi : ModelCatalogApi {
        /** What a `GET` answers now. */
        var status: ModelCatalogStatusResponse = statusOf(models("m1" to false, "m2" to false))

        /** The answer to a tick, or [failure] instead of one. */
        var answer: (SetModelCatalogModelsShownRequest) -> ModelCatalogStatusResponse = { status }
        var failure: Exception? = null

        /** Held open while set, so a test can read the state mid-flight. */
        var gate: CompletableDeferred<Unit>? = null

        /** What one machine's read (or probe) throws, when the hub refuses it. */
        var machineActionFailure: Exception? = null

        val ticks = mutableListOf<SetModelCatalogModelsShownRequest>()

        override suspend fun setModelCatalogModelsShown(request: SetModelCatalogModelsShownRequest): ModelCatalogStatusResponse {
            ticks += request
            gate?.await()
            failure?.let { throw it }
            return answer(request)
        }

        override suspend fun getModelCatalog(): ModelCatalogStatusResponse = status
        override suspend fun getModelCatalogCalls(machineId: String): ModelCallAuditResponse = ModelCallAuditResponse()
        override suspend fun recollectModelCatalogMachine(machineId: String): ModelCatalogStatusResponse {
            machineActionFailure?.let { throw it }
            return status
        }
        override suspend fun deleteModelCatalogMachine(machineId: String): ModelCatalogStatusResponse = status
        override suspend fun updateModelCatalogSource(sourceId: String, request: UpdateModelCatalogSourceRequest) = status
        override suspend fun addModelCatalogModel(request: AddModelCatalogModelRequest) = status
        override suspend fun updateModelCatalogModel(modelId: String, request: UpdateModelCatalogModelRequest) = status
        override suspend fun discoverModelCatalogSource(sourceId: String) = status
        override suspend fun recollectModelCatalog() = status
        override suspend fun probeModelCatalogMachine(machineId: String) = status
        override suspend fun deleteModelCatalogSource(sourceId: String) = status
        override suspend fun acknowledgeModelCatalogUnreadable() = status
        override suspend fun deleteModelCatalogModel(modelId: String) = status
        override suspend fun deleteModelCatalog() = status
    }

    private fun TestScope.viewModel(api: ScriptedApi): ModelCatalogViewModel {
        val page = ModelCatalogViewModel(api, backgroundScope)
        runCurrent()
        return page
    }

    private fun ModelCatalogViewModel.shownOf(id: String): Boolean? =
        state.value.status?.catalog?.models?.firstOrNull { it.id == id }?.shownInPicker

    @Test
    fun `a tick shows at once and the hub's answer is what stays`() = runTest {
        val api = ScriptedApi()
        val page = viewModel(api)
        val gate = CompletableDeferred<Unit>()
        api.gate = gate
        // The hub answers with the whole status, and its own idea of the flag.
        api.answer = { request ->
            val ids = request.ids.toSet()
            statusOf(models("m1" to true, "m2" to true))
                .copy(
                    catalog = ModelCatalogSnapshot(
                        revision = 7L,
                        models = listOf(
                            model("m1", shown = "m1" in ids),
                            model("m2", shown = "m2" in ids),
                            model("m3", shown = false),
                        ),
                    ),
                )
        }

        assertEquals(false, page.shownOf("m1"))
        page.toggleManyShown(listOf("m1", "m2"), true)
        runCurrent()

        // Before the hub has answered: the boxes already show what was clicked,
        // and the page is waiting on it.
        assertEquals(true, page.shownOf("m1"), "the tick is optimistic")
        assertEquals(true, page.shownOf("m2"))
        assertTrue(page.state.value.mutationBusy)
        assertEquals(listOf(listOf("m1", "m2")), api.ticks.map { it.ids }, "one request for the lot")

        gate.complete(Unit)
        runCurrent()

        assertFalse(page.state.value.mutationBusy)
        assertEquals(true, page.shownOf("m1"))
        // The response's own list is what the page keeps — a model it named that
        // the page had not seen yet is there too.
        assertEquals(listOf("m1", "m2", "m3"), page.state.value.status?.catalog?.models?.map { it.id })
        assertEquals(7L, page.state.value.status?.catalog?.revision)
    }

    @Test
    fun `a single tick goes down the same path`() = runTest {
        val api = ScriptedApi()
        val page = viewModel(api)
        api.answer = { request -> statusOf(models("m1" to request.shown, "m2" to false)) }

        page.toggleModelShown("m1", true)
        runCurrent()

        assertEquals(listOf(listOf("m1")), api.ticks.map { it.ids })
        assertTrue(api.ticks.single().shown)
        assertEquals(true, page.shownOf("m1"))
    }

    @Test
    fun `a refusal puts back the flags it changed, not a snapshot a refresh has outgrown`() = runTest {
        val api = ScriptedApi()
        val page = viewModel(api)

        // A note is up under the machine's row (its runner is not back yet).
        api.machineActionFailure = ApiError(409, code = "handlers-not-registered")
        page.recollectMachine("m-home")
        runCurrent()
        assertEquals("m-home", page.state.value.machineNote?.machineId)

        val gate = CompletableDeferred<Unit>()
        api.gate = gate
        api.failure = ApiError(500)
        page.toggleManyShown(listOf("m1", "m2"), true)
        runCurrent()
        assertEquals(true, page.shownOf("m1"))
        assertEquals(true, page.shownOf("m2"))

        // Meanwhile a refresh lands: the hub's list has a model the page did not
        // have, and the machine's note is still true for it.
        api.status = statusOf(models("m1" to false, "m2" to false, "m3" to false))
        page.refreshNow()
        runCurrent()
        assertEquals(listOf("m1", "m2", "m3"), page.state.value.status?.catalog?.models?.map { it.id })
        assertNotNull(page.state.value.machineNote)

        gate.complete(Unit)
        runCurrent()

        // The refusal puts the two flags back...
        assertEquals(false, page.shownOf("m1"))
        assertEquals(false, page.shownOf("m2"))
        // ...and leaves everything the refresh brought alone: restoring the
        // snapshot wholesale would delete a model the hub has just added and the
        // note the page has just re-derived.
        assertEquals(listOf("m1", "m2", "m3"), page.state.value.status?.catalog?.models?.map { it.id })
        assertNotNull(page.state.value.machineNote, "a concurrent refresh's note is not the rollback's to drop")
        assertTrue(page.state.value.mutationError != null)
        assertFalse(page.state.value.mutationBusy)
    }

    @Test
    fun `a refusal is the page's error and no checkbox stays ahead of the hub`() = runTest {
        val api = ScriptedApi()
        val page = viewModel(api)
        api.failure = ApiError(500)

        page.toggleModelShown("m2", true)
        runCurrent()

        assertEquals(false, page.shownOf("m2"), "the tick is put back")
        assertEquals(false, page.shownOf("m1"), "and nothing else moves")
        assertFalse(page.state.value.mutationBusy)
        assertNotNull(page.state.value.mutationError)
    }
}

private fun models(vararg shown: Pair<String, Boolean>): List<ModelCatalogModel> =
    shown.map { (id, isShown) -> model(id, isShown) }

private fun model(id: String, shown: Boolean): ModelCatalogModel = ModelCatalogModel(
    id = id,
    sourceId = "src_1",
    model = "vendor/$id",
    name = id.uppercase(),
    shownInPicker = shown,
)

private fun statusOf(models: List<ModelCatalogModel>): ModelCatalogStatusResponse = ModelCatalogStatusResponse(
    disabled = false,
    catalog = ModelCatalogSnapshot(revision = 0L, models = models),
    machines = listOf(
        ModelCatalogMachineStatus(
            machineId = "m-home",
            name = "Home",
            online = true,
            capable = true,
            collectedAt = 1L,
            claude = ModelCatalogMachineAgentView(status = "managed"),
            dsh = ModelCatalogMachineAgentView(status = "routes"),
            reachability = mapOf(
                "src_1" to ModelCatalogReachabilityView(
                    claude = ProbeModelSourceResult(state = "ok"),
                    dsh = ProbeModelSourceResult(state = "ok"),
                    checkedAt = 100L,
                ),
            ),
        ),
    ),
)
