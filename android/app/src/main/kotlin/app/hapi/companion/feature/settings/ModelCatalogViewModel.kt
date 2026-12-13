package app.hapi.companion.feature.settings

import app.hapi.data.api.ModelCatalogApi
import app.hapi.protocol.wire.AddModelCatalogModelRequest
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.SetModelCatalogModelsShownRequest
import app.hapi.protocol.wire.UpdateModelCatalogModelRequest
import app.hapi.protocol.wire.UpdateModelCatalogSourceRequest
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class MachineBusyAction(
    val machineId: String,
    val kind: Kind,
) {
    enum class Kind { RECOLLECT, PROBE }
}

/**
 * A note under a machine's row that is not a failure (web `machineNote`): the
 * machine's runner is not connected yet, nothing was tried, and its gateways are
 * tried again on their own once it is.
 *
 * [lastTriedAt] is the machine's last gateway check as the status had it when
 * the note was raised ([machineLastTriedAt]): once the status shows a later
 * moment the hub has tried the machine again, the note is no longer true, and it
 * goes. A failure's words stay — that attempt did fail.
 */
data class MachineNote(
    val machineId: String,
    val lastTriedAt: Long = -1L,
)

data class ModelCallsAuditState(
    val loading: Boolean = false,
    val response: ModelCallAuditResponse? = null,
    val error: String? = null,
)

data class ModelCatalogScreenState(
    val loading: Boolean = true,
    val refreshing: Boolean = false,
    val status: ModelCatalogStatusResponse? = null,
    val loadError: String? = null,
    val mutationBusy: Boolean = false,
    /**
     * Why a change of the list was refused, in the page's words where it has
     * them (a gateway given another's name) and the hub's own sentence
     * otherwise ([catalogChangeErrorMessage]). Null when nothing was refused.
     */
    val mutationError: CatalogChangeErrorText? = null,
    val discoveringSourceId: String? = null,
    val machineBusy: MachineBusyAction? = null,
    val machineError: Pair<String, String>? = null,
    /** Not a failure, said under the row it was asked from (P6s); gone once that machine has been tried again. */
    val machineNote: MachineNote? = null,
    /** Web `mutations.recollectAll.isPending`: every machine is being asked for its list. */
    val recollectingAll: Boolean = false,
    /** Web `readAllError`: why reading every machine again did not work. */
    val recollectAllError: String? = null,
    val selectedCallsMachineId: String? = null,
    val callsByMachine: Map<String, ModelCallsAuditState> = emptyMap(),
)

class ModelCatalogViewModel(
    private val api: ModelCatalogApi,
    private val scope: CoroutineScope,
    loadOnInit: Boolean = true,
) {
    private val mutableState = MutableStateFlow(ModelCatalogScreenState())
    val state: StateFlow<ModelCatalogScreenState> = mutableState.asStateFlow()

    init {
        if (loadOnInit) refresh(initial = true)
    }

    fun refresh(initial: Boolean = false) {
        scope.launch { refreshNow(initial = initial) }
    }

    suspend fun refreshNow(initial: Boolean = false) {
        mutableState.update {
            it.copy(
                loading = initial && it.status == null,
                refreshing = !initial,
                loadError = null,
            )
        }
        try {
            val response = api.getModelCatalog()
            mutableState.update { cur ->
                withStatus(cur.copy(loading = false, refreshing = false, loadError = null), response)
            }
        } catch (c: CancellationException) {
            throw c
        } catch (e: Exception) {
            mutableState.update {
                it.copy(
                    loading = false,
                    refreshing = false,
                    loadError = e.message?.takeIf { m -> m.isNotBlank() } ?: "",
                )
            }
        }
    }

    /** The status, with the recent-calls machine kept when the new list still has it (web `models.tsx`). */
    private fun withStatus(cur: ModelCatalogScreenState, response: ModelCatalogStatusResponse): ModelCatalogScreenState {
        val defaultMachine = cur.selectedCallsMachineId
            ?.takeIf { id -> response.machines.any { it.machineId == id } }
            ?: response.machines.firstOrNull { it.gone != true }?.machineId
            ?: response.machines.firstOrNull()?.machineId
        return cur.copy(status = response, selectedCallsMachineId = defaultMachine, machineNote = freshNote(cur.machineNote, response))
    }

    /**
     * The note, when it is still true: a machine that is gone from the status, or
     * one the hub has tried again since (a later `checkedAt` on any of its
     * gateways), is not a machine whose runner "is not back yet" any more
     * (web `models.tsx`'s effect over `machineLastTriedAt`).
     */
    private fun freshNote(note: MachineNote?, response: ModelCatalogStatusResponse): MachineNote? {
        if (note == null) return null
        val machine = response.machines.firstOrNull { it.machineId == note.machineId } ?: return null
        return if (machineLastTriedAt(machine) == note.lastTriedAt) note else null
    }

    /**
     * Ticks one model in or out of the pickers (web `mutations.setShown` with a
     * single id). Optimistic — see [toggleModelsShown].
     */
    fun toggleModelShown(modelId: String, shown: Boolean) {
        toggleModelsShown(listOf(modelId), shown)
    }

    /** Ticks several at once down the same path (web `setShown`'s `ids` list). */
    fun toggleManyShown(ids: List<String>, shown: Boolean) {
        if (ids.isEmpty()) return
        toggleModelsShown(ids, shown)
    }

    /**
     * The optimistic tick (web `useModelCatalogMutations`' `onMutate` /
     * `onError` / `onSuccess`): the checkbox follows the click at once —
     * `status.catalog.models[].shownInPicker` is set before the hub is asked —
     * so the row is never the last thing to know it was tapped.
     *
     * The rollback puts back *only the flags this click changed*, read off the
     * status as it is now, and not the whole snapshot it was taken from: a
     * refresh that landed while the request was in flight owes the page a
     * newer answer than a snapshot can hold, and restoring the snapshot would
     * throw that answer away — the machine note it re-derived included. The
     * hub's answer replaces the status on success, through [withStatus], which
     * is what keeps a note raised concurrently from being dropped either.
     */
    private fun toggleModelsShown(ids: List<String>, shown: Boolean) {
        if (mutableState.value.mutationBusy) return
        val idSet = ids.toSet()
        // What each ticked model said before the click, for the rollback.
        val before = mutableState.value.status?.catalog?.models
            ?.filter { it.id in idSet }
            ?.associate { it.id to it.shownInPicker }
            .orEmpty()
        mutableState.update { cur ->
            cur.copy(
                mutationBusy = true,
                mutationError = null,
                status = cur.status?.let { status -> status.withShown(idSet, shown) },
            )
        }
        scope.launch {
            try {
                val updated = api.setModelCatalogModelsShown(SetModelCatalogModelsShownRequest(ids, shown))
                mutableState.update { cur -> withStatus(cur.copy(mutationBusy = false), updated) }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update { cur ->
                    cur.copy(
                        mutationBusy = false,
                        mutationError = catalogChangeErrorText(e),
                        status = cur.status?.let { status -> status.restoreShown(before) },
                    )
                }
            }
        }
    }

    /** [status] with [ids]'s flag set to [shown] — the optimistic half of the tick. */
    private fun ModelCatalogStatusResponse.withShown(ids: Set<String>, shown: Boolean): ModelCatalogStatusResponse {
        val snapshot = catalog ?: return this
        return copy(
            catalog = snapshot.copy(
                models = snapshot.models.map { model ->
                    if (model.id in ids) model.copy(shownInPicker = shown) else model
                },
            ),
        )
    }

    /** [status] with the flags [before] remembers put back — the rollback half. */
    private fun ModelCatalogStatusResponse.restoreShown(before: Map<String, Boolean>): ModelCatalogStatusResponse {
        if (before.isEmpty()) return this
        val snapshot = catalog ?: return this
        return copy(
            catalog = snapshot.copy(
                models = snapshot.models.map { model ->
                    before[model.id]?.let { model.copy(shownInPicker = it) } ?: model
                },
            ),
        )
    }

    fun setSourceContext1m(sourceId: String, enabled: Boolean) {
        runStatusMutation {
            api.updateModelCatalogSource(sourceId, UpdateModelCatalogSourceRequest(context1m = enabled))
        }
    }

    suspend fun renameSource(sourceId: String, name: String) {
        applyStatusMutation {
            api.updateModelCatalogSource(sourceId, UpdateModelCatalogSourceRequest(name = name.trim()))
        }
    }

    suspend fun setSourceAddress(sourceId: String, baseUrl: String) {
        applyStatusMutation {
            api.updateModelCatalogSource(sourceId, UpdateModelCatalogSourceRequest(baseUrl = baseUrl.trim()))
        }
    }

    suspend fun setSourceFastModel(sourceId: String, fastModel: String?) {
        applyStatusMutation {
            api.updateModelCatalogSource(
                sourceId,
                UpdateModelCatalogSourceRequest(fastModel = OptionalField.Present(fastModel)),
            )
        }
    }

    suspend fun addModel(sourceId: String, model: String, name: String?) {
        applyStatusMutation {
            api.addModelCatalogModel(
                AddModelCatalogModelRequest(
                    sourceId = sourceId,
                    model = model.trim(),
                    name = name?.trim()?.takeIf { it.isNotEmpty() },
                ),
            )
        }
    }

    suspend fun renameModel(modelId: String, name: String?) {
        applyStatusMutation {
            api.updateModelCatalogModel(
                modelId,
                UpdateModelCatalogModelRequest(name = OptionalField.Present(name)),
            )
        }
    }

    fun discoverSource(sourceId: String) {
        if (mutableState.value.discoveringSourceId != null) return
        mutableState.update { it.copy(discoveringSourceId = sourceId, mutationError = null) }
        scope.launch {
            try {
                val updated = api.discoverModelCatalogSource(sourceId)
                mutableState.update { it.copy(status = updated, discoveringSourceId = null) }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update {
                    it.copy(
                        discoveringSourceId = null,
                        mutationError = catalogChangeErrorText(e),
                    )
                }
            }
        }
    }

    suspend fun deleteSource(sourceId: String) {
        applyStatusMutation { api.deleteModelCatalogSource(sourceId) }
    }

    suspend fun deleteModel(modelId: String) {
        applyStatusMutation { api.deleteModelCatalogModel(modelId) }
    }

    fun recollectMachine(machineId: String) {
        runMachineAction(machineId, MachineBusyAction.Kind.RECOLLECT) {
            api.recollectModelCatalogMachine(machineId)
        }
    }

    /**
     * Reads every online machine again (web `mutations.recollectAll`): the page
     * shows the read as pending until the whole fleet has answered, and a
     * failure is the page's own error line rather than a machine's.
     */
    fun recollectAll() {
        if (mutableState.value.recollectingAll) return
        mutableState.update { it.copy(recollectingAll = true, recollectAllError = null) }
        scope.launch {
            try {
                val updated = api.recollectModelCatalog()
                mutableState.update { cur -> withStatus(cur.copy(recollectingAll = false), updated) }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update {
                    it.copy(
                        recollectingAll = false,
                        recollectAllError = e.message?.takeIf { m -> m.isNotBlank() } ?: "",
                    )
                }
            }
        }
    }

    fun probeMachine(machineId: String) {
        runMachineAction(machineId, MachineBusyAction.Kind.PROBE) {
            api.probeModelCatalogMachine(machineId)
        }
    }

    /**
     * Forgets a machine the hub no longer knows, or one that is away (web
     * `mutations.removeMachine`): the row goes, and comes back if the machine
     * does. The note under the row is not a failure and goes with the ask.
     */
    fun forgetMachine(machineId: String) {
        mutableState.update { it.copy(machineError = null, machineNote = null) }
        scope.launch {
            try {
                val updated = api.deleteModelCatalogMachine(machineId)
                mutableState.update { cur ->
                    cur.copy(
                        status = updated,
                        selectedCallsMachineId = cur.selectedCallsMachineId?.takeIf { id -> updated.machines.any { it.machineId == id } },
                    )
                }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update {
                    it.copy(machineError = machineId to (e.message?.takeIf { m -> m.isNotBlank() } ?: ""))
                }
            }
        }
    }

    fun acknowledgeUnreadable() {
        runStatusMutation { api.acknowledgeModelCatalogUnreadable() }
    }

    suspend fun disableCatalog() {
        applyStatusMutation { api.deleteModelCatalog() }
    }

    fun selectCallsMachine(machineId: String) {
        mutableState.update { it.copy(selectedCallsMachineId = machineId) }
        loadCalls(machineId)
    }

    fun loadCalls(machineId: String) {
        mutableState.update { cur ->
            val prev = cur.callsByMachine[machineId] ?: ModelCallsAuditState()
            cur.copy(callsByMachine = cur.callsByMachine + (machineId to prev.copy(loading = true, error = null)))
        }
        scope.launch {
            try {
                val res = api.getModelCatalogCalls(machineId)
                mutableState.update { cur ->
                    cur.copy(callsByMachine = cur.callsByMachine + (machineId to ModelCallsAuditState(loading = false, response = res)))
                }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update { cur ->
                    val prev = cur.callsByMachine[machineId] ?: ModelCallsAuditState()
                    cur.copy(
                        callsByMachine = cur.callsByMachine + (
                            machineId to prev.copy(
                                loading = false,
                                error = e.message?.takeIf { m -> m.isNotBlank() } ?: "",
                            )
                        ),
                    )
                }
            }
        }
    }

    private fun runStatusMutation(call: suspend () -> ModelCatalogStatusResponse) {
        if (mutableState.value.mutationBusy) return
        mutableState.update { it.copy(mutationBusy = true, mutationError = null) }
        scope.launch {
            try {
                val updated = call()
                mutableState.update { it.copy(status = updated, mutationBusy = false) }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                mutableState.update {
                    it.copy(
                        mutationBusy = false,
                        mutationError = catalogChangeErrorText(e),
                    )
                }
            }
        }
    }

    private suspend fun applyStatusMutation(call: suspend () -> ModelCatalogStatusResponse) {
        val updated = call()
        mutableState.update { it.copy(status = updated, mutationError = null) }
    }

    /**
     * Asks one machine for its list, or for its gateways to be tried. A refusal
     * that is not a failure — the machine's runner is not back yet
     * (`handlers-not-registered`) — is a note under the row rather than an error,
     * because nothing was tried and nothing was marked unreachable; everything
     * else is the failure it is (web `runMachineAction`).
     */
    private fun runMachineAction(
        machineId: String,
        kind: MachineBusyAction.Kind,
        call: suspend () -> ModelCatalogStatusResponse,
    ) {
        if (mutableState.value.machineBusy != null) return
        mutableState.update { it.copy(machineBusy = MachineBusyAction(machineId, kind), machineError = null, machineNote = null) }
        scope.launch {
            try {
                val updated = call()
                mutableState.update { cur ->
                    cur.copy(status = updated, machineBusy = null, machineNote = freshNote(cur.machineNote, updated))
                }
            } catch (c: CancellationException) {
                throw c
            } catch (e: Exception) {
                val asked = mutableState.value.status?.machines?.firstOrNull { it.machineId == machineId }
                when (val outcome = machineActionOutcome(e, "")) {
                    MachineActionOutcome.NotYetConnected -> mutableState.update { cur ->
                        cur.copy(
                            machineBusy = null,
                            machineNote = MachineNote(
                                machineId = machineId,
                                lastTriedAt = asked?.let(::machineLastTriedAt) ?: -1L,
                            ),
                        )
                    }
                    is MachineActionOutcome.Error -> mutableState.update { cur ->
                        cur.copy(machineBusy = null, machineError = machineId to outcome.message)
                    }
                }
            }
        }
    }
}
