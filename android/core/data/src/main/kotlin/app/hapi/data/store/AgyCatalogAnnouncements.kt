package app.hapi.data.store

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch

/**
 * What a picker that holds an agy catalog is told to read again.
 *
 * The web has one React-Query cache entry per machine
 * (`useAgyModels` → `queryKeys.machineAgyModels(machineId)`), so a single
 * `cancelQueries` + `invalidateQueries` is seen by every picker of that
 * machine at once (`lib/agyCatalogAnnouncement.ts`). Here the pickers are
 * separate view models, so the announcement is broadcast and each one decides
 * whether it is showing that machine.
 */
sealed interface AgyCatalogRefresh {
    /** `machine-agy-models-updated`: this machine announced a newer listing. */
    data class Machine(val machineId: String) : AgyCatalogRefresh

    /**
     * A handshake the hub could not replay (`resume: gap`): the announcements
     * made during the gap are gone, so every machine's catalog is read again
     * (web `refreshAllAgyCatalogs`, `App.tsx:479`).
     */
    data object All : AgyCatalogRefresh
}

/**
 * Fan-out of agy catalog announcements to whatever holds a catalog right now.
 *
 * `SyncTargets.onAgyModelsUpdated` is the only producer ([announce],
 * [announceAll] from the gap resync). A picker collects [refreshes] for as
 * long as it is showing a catalog — the create form while its agent is `agy`
 * with a machine picked, the conversation's model sheet while it holds that
 * session's machine catalog. Nothing collects, nothing is asked for: a
 * `machine-agy-models-updated` for a machine no form has open costs no HTTP
 * request (the web's disabled/unmounted query).
 *
 * The hub announces per machine in bursts (a catalog re-probe writes the
 * whole listing), so events for the same machine inside [debounceMs] are one
 * refresh — a later event restarts the window. Different machines never share
 * a window; a [AgyCatalogRefresh.All] coalesces the machines it covers.
 */
class AgyCatalogAnnouncements(
    private val scope: CoroutineScope,
    /** Quiet window one machine's announcements are folded into. */
    private val debounceMs: Long = DEFAULT_DEBOUNCE_MS,
) {
    private val _refreshes = MutableSharedFlow<AgyCatalogRefresh>(extraBufferCapacity = 32)

    /** Emitted once per debounced announcement; no replay — a picker opened later reads the catalog itself. */
    val refreshes: SharedFlow<AgyCatalogRefresh> = _refreshes.asSharedFlow()

    private val lock = Any()
    /** Machines with a window open, guarding a repeat announcement from opening a second one. */
    private val pending = HashMap<String, Job>()
    private var pendingAll: Job? = null

    /** `machine-agy-models-updated` for [machineId]. */
    fun announce(machineId: String) {
        if (machineId.isEmpty()) return
        synchronized(lock) {
            // A newer announcement owns the window; the older one never fires.
            pending.remove(machineId)?.cancel()
            pending[machineId] = scope.launch {
                delay(debounceMs)
                synchronized(lock) { pending.remove(machineId) }
                _refreshes.emit(AgyCatalogRefresh.Machine(machineId))
            }
        }
    }

    /** A gap handshake: every open picker reads its machine's catalog again. */
    fun announceAll() {
        synchronized(lock) {
            pendingAll?.cancel()
            pendingAll = scope.launch {
                delay(debounceMs)
                synchronized(lock) { pendingAll = null }
                _refreshes.emit(AgyCatalogRefresh.All)
            }
        }
    }

    private companion object {
        /**
         * A catalog re-probe answers with the whole listing at once; the hub
         * announces it once, but a machine that is re-probed repeatedly (sign-in
         * fixed, then a switch) would otherwise have the form read the same
         * listing several times.
         */
        const val DEFAULT_DEBOUNCE_MS = 400L
    }
}
