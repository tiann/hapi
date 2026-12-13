package app.hapi.companion.feature.settings

import app.hapi.data.store.MachineListStore
import app.hapi.data.store.SessionListStore
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.SessionSummary
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn

/** Transport seam over `PATCH /api/machines/:id` (fake in JVM tests). */
fun interface RenameMachineGateway {
    /**
     * An empty [displayName] clears the custom name back to the hostname
     * (hence no min-length). Throws on transport/hub failure.
     */
    suspend fun rename(machineId: String, displayName: String)
}

/**
 * What the Machines page reads off the session list: how many sessions are
 * online in all (the header's line and the confirm's count), how many on each
 * machine (the row's own button and the count that ask would take), and the
 * names to say in the progress dialog.
 *
 * "Online" is the web's `session.active` — the hub's word that the session's
 * process is reachable — not this page's own idea of anything.
 */
data class OnlineSessions(
    val total: Int = 0,
    /** Active sessions per machine id; a machine with none is absent. */
    val byMachine: Map<String, Int> = emptyMap(),
    /** Every session's name, so a run's row can name one that is no longer in the list. */
    val names: Map<String, String> = emptyMap(),
) {
    /** How many of one machine's sessions are online (web `onlineOf`). */
    fun countFor(machineId: String): Int = byMachine[machineId] ?: 0

    /** Web `sessionName`: the session's name, else the last segment of its path, else nothing. */
    fun nameOf(sessionId: String): String? = names[sessionId]

    companion object {
        val EMPTY = OnlineSessions()

        /** What the session list says, as this page reads it. */
        fun of(sessions: List<SessionSummary>): OnlineSessions {
            val names = sessions.mapNotNull { session -> sessionName(session)?.let { session.id to it } }.toMap()
            val byMachine = sessions.filter { it.active }
                .mapNotNull { it.metadata?.machineId?.takeIf { machineId -> machineId.isNotEmpty() } }
                .groupingBy { it }
                .eachCount()
            return OnlineSessions(
                total = sessions.count { it.active },
                byMachine = byMachine,
                names = names,
            )
        }

        private fun sessionName(session: SessionSummary): String? =
            session.metadata?.name?.takeIf { it.isNotEmpty() }
                ?: session.metadata?.path?.split('/')?.filter { it.isNotEmpty() }?.lastOrNull()
    }
}

/** Row-level presentation helpers (web `useMachineLabels` + `machines.tsx`). */
object MachinesUi {

    /** Web `getMachineTitle`: displayName → host → id prefix (blank = skip). */
    fun title(machine: Machine): String =
        machine.metadata?.displayName?.takeIf { it.isNotEmpty() }
            ?: machine.metadata?.host?.takeIf { it.isNotEmpty() }
            ?: machine.id.take(8)

    /** Web subtitle: `[host, platform].filter(Boolean).join(' · ')`. */
    fun subtitle(machine: Machine): String? {
        val parts = listOfNotNull(
            machine.metadata?.host?.takeIf { it.isNotEmpty() },
            machine.metadata?.platform?.takeIf { it.isNotEmpty() },
        )
        return if (parts.isEmpty()) null else parts.joinToString(" · ")
    }
}

/** What a save attempt did (drives the row's edit/error state). */
sealed interface RenameOutcome {
    /** Renamed on the hub; the store was refreshed. */
    data object Saved : RenameOutcome

    /** Draft matched the stored name — no request was sent (web `save`). */
    data object Unchanged : RenameOutcome

    /** Rename failed; the row stays in edit mode with the error shown. */
    data object Failed : RenameOutcome
}

/**
 * Machines settings screen state (web `/settings/machines` twin): the live
 * machine list (in-memory [MachineListStore] — the hub only returns online
 * runners, and offline machines are dropped from the store on SSE) plus inline
 * rename. An unchanged draft short-circuits without a request; an empty name
 * clears the custom name back to the hostname; success refreshes the store
 * (web `invalidateQueries(queryKeys.machines)`).
 *
 * P6p adds "restart all sessions": the header's count of online sessions, the
 * button that asks about every one of them, each machine row's own ask about
 * its sessions, and the run those clicks start ([restart]) — the same list the
 * session page holds is what a restart of everything takes, as on the web.
 */
class MachinesViewModel(
    private val machineStore: MachineListStore,
    private val renameGateway: RenameMachineGateway,
    private val scope: CoroutineScope,
    /** The session list: what "online" counts, and the names the restart dialog says. */
    sessionStore: SessionListStore,
    /** The five restart endpoints (web `useSessionRestartAll`'s `api`). */
    restartGateway: SessionRestartGateway,
) {

    val machines = machineStore.machines

    /** Online sessions in all, per machine, and by name — the page's counts and the dialog's rows. */
    val online: StateFlow<OnlineSessions> = sessionStore.sessions
        .map(OnlineSessions::of)
        .stateIn(scope, SharingStarted.Eagerly, OnlineSessions.EMPTY)

    /**
     * "Restart all sessions", from the click to the last session of the run: the
     * dialog's whole state machine, kept here so the page survives a
     * recomposition and dies with its view model.
     */
    val restart: RestartSessionsMachine = RestartSessionsMachine(restartGateway, scope)

    init {
        // Fresh list on entry (web `useMachines` refetch); coalesced + silent.
        machineStore.scheduleRefresh()
    }

    /**
     * A machine's name as the restart dialog says it (`permission_needed` names
     * the machine whose Documents permission is missing).
     */
    fun machineName(machineId: String): String? =
        machines.value.firstOrNull { it.id == machineId }?.let(MachinesUi::title)

    /** A session's name as the restart dialog says it, when the list still holds the session. */
    fun sessionName(sessionId: String): String? = online.value.nameOf(sessionId)

    /**
     * Saves [draft] for [machineId]. The comparison baseline is the stored
     * display name (not the title fallback), exactly like the web row.
     */
    suspend fun rename(machineId: String, draft: String): RenameOutcome {
        val machine = machines.value.firstOrNull { it.id == machineId }
        val next = draft.trim()
        if (machine != null && next == (machine.metadata?.displayName ?: "")) {
            return RenameOutcome.Unchanged
        }
        return try {
            renameGateway.rename(machineId, next)
            // The hub also pushes a machine-updated SSE; a direct refresh makes
            // the new name land immediately even when the event races or is
            // dropped. Best-effort: the rename itself already succeeded.
            runCatching { machineStore.refresh() }
            RenameOutcome.Saved
        } catch (cancellation: CancellationException) {
            throw cancellation
        } catch (_: Exception) {
            RenameOutcome.Failed
        }
    }
}
