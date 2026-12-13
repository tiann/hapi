package app.hapi.data.store

import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.MachinePatches
import app.hapi.protocol.wire.OptionalField
import app.hapi.protocol.wire.SyncEvent
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonNull

/** Machine-list store surface (production impl [MachineStore]; tests fake it). */
interface MachineListStore {
    /** API order preserved (the reference never re-sorts machines). */
    val machines: StateFlow<List<Machine>>

    /**
     * Persisted machine id → name cache ([MachineLabelStore]): the fallback
     * for a machine whose row is gone — the hub lists online runners only, so
     * an offline machine would otherwise lose its name. Empty where the store
     * keeps no cache (tests, previews).
     */
    val machineLabels: StateFlow<Map<String, String>>
        get() = NO_MACHINE_LABELS

    /** `GET /api/machines`. Throws on failure. */
    suspend fun refresh()

    /** Coalesced fire-and-forget [refresh]. */
    fun scheduleRefresh()

    /** Routes the `machine-updated` SSE event. */
    fun applyMachineEvent(event: SyncEvent.MachineUpdated)
}

/** What a store without a label cache answers; shared so the flow identity is stable. */
internal val NO_MACHINE_LABELS: StateFlow<Map<String, String>> = MutableStateFlow(emptyMap())

/**
 * Online machines for one hub. `machine-updated` handling is the exact web
 * decision tree (`web/src/hooks/useSSE.ts` + `sse.md#syncevent-union-13-types`):
 *
 * 1. full `Machine` → upsert — except `active: false`, which removes;
 * 2. explicit `null` data → machine removed;
 * 3. strict `MachinePatch` with `active: false` → remove; any other patch
 *    carries too little to upsert → refetch;
 * 4. absent / unparseable data → refetch.
 *
 * Every list the store settles on is also written back to [labelStore]
 * (web `useMachineLabels`'s localStorage write), so a machine that later goes
 * offline keeps the name it had instead of an id prefix.
 */
class MachineStore(
    private val api: HapiApi,
    private val scope: CoroutineScope,
    snapshotDir: File? = null,
    private val labelStore: MachineLabelStore? = null,
    private val refreshBatchMs: Long = REFRESH_BATCH_MS,
) : MachineListStore {

    private val snapshot: JsonSnapshotStore<List<Machine>>? = snapshotDir?.let { dir ->
        JsonSnapshotStore(
            file = File(dir, "machines.json"),
            serializer = ListSerializer(Machine.serializer()),
            scope = scope,
        )
    }

    private val _machines = MutableStateFlow(snapshot?.load() ?: emptyList())
    override val machines: StateFlow<List<Machine>> = _machines.asStateFlow()

    /** The cached names, written back below; empty when this store has no cache. */
    override val machineLabels: StateFlow<Map<String, String>> = labelStore?.labels ?: NO_MACHINE_LABELS

    init {
        // The snapshot the process restarts on is a settled list too: its names
        // are what the cache must keep once the hub stops listing them.
        _machines.value.takeIf { it.isNotEmpty() }?.let(::recordLabels)
    }

    private val refreshMutex = Mutex()
    private val refreshQueued = AtomicBoolean(false)

    /** Forces the debounced snapshot to disk (app background / tests). */
    suspend fun flushPersistence() {
        snapshot?.flush()
    }

    override suspend fun refresh() {
        refreshMutex.withLock {
            val response = api.getMachines()
            updateMachines { response.machines }
        }
    }

    override fun scheduleRefresh() {
        if (!refreshQueued.compareAndSet(false, true)) return
        scope.launch {
            delay(refreshBatchMs)
            refreshQueued.set(false)
            try {
                refresh()
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // Retried by the next event or manual refresh.
            }
        }
    }

    override fun applyMachineEvent(event: SyncEvent.MachineUpdated) {
        when (val data = event.data) {
            OptionalField.Absent -> scheduleRefresh()
            is OptionalField.Present -> {
                val element = data.value
                val machine = if (element is JsonNull) null else runCatching {
                    HapiJson.decodeFromJsonElement(Machine.serializer(), element)
                }.getOrNull()
                when {
                    machine != null -> upsert(machine)
                    element is JsonNull -> remove(event.machineId)
                    else -> {
                        val patch = MachinePatches.parse(element)
                        if (patch?.active == false) remove(event.machineId) else scheduleRefresh()
                    }
                }
            }
        }
    }

    /** Web `upsertMachine`: inactive rows are dropped, order preserved. */
    private fun upsert(machine: Machine) {
        updateMachines { list ->
            val index = list.indexOfFirst { it.id == machine.id }
            if (!machine.active) {
                if (index >= 0) list.toMutableList().also { it.removeAt(index) } else list
            } else {
                val next = list.toMutableList()
                if (index >= 0) next[index] = machine else next.add(machine)
                next
            }
        }
    }

    private fun remove(machineId: String) {
        updateMachines { list ->
            val next = list.filter { it.id != machineId }
            if (next.size == list.size) list else next
        }
    }

    private fun updateMachines(transform: (List<Machine>) -> List<Machine>) {
        while (true) {
            val previous = _machines.value
            val next = transform(previous)
            if (next === previous) return
            if (_machines.compareAndSet(previous, next)) {
                snapshot?.scheduleWrite(next)
                recordLabels(next)
                return
            }
        }
    }

    /**
     * Writes the settled list's names into the cache (web: the write-back
     * effect on every render). Fire-and-forget — the list itself never waits on
     * the cache — but every write re-reads the stored map, so a burst of
     * updates collapses to the last name per machine.
     */
    private fun recordLabels(machines: List<Machine>) {
        val store = labelStore ?: return
        scope.launch {
            try {
                store.record(machines)
            } catch (cancellation: CancellationException) {
                throw cancellation
            } catch (_: Exception) {
                // The cache is a convenience: a failed write must not break the list.
            }
        }
    }

    private companion object {
        const val REFRESH_BATCH_MS: Long = 16
    }
}
