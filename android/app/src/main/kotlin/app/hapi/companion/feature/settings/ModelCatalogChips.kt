package app.hapi.companion.feature.settings

import app.hapi.protocol.wire.ModelCatalogGroupView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSourceView

/**
 * What a machine can do with a model, in a few words — a port of the web's
 * `chipForMachine` (`web/src/components/settings/ModelCatalogList.tsx`) and of
 * `formatChipUnavailableReason` (`web/src/lib/modelCatalogLabels.ts`).
 *
 * Every model row carries one chip per machine the page knows, so a model that
 * only one machine can reach says so before the operator ticks it and finds out
 * in a session that it cannot run: green when some agent on that machine
 * reaches the gateway, red when none does (and why), grey when there is nothing
 * to say yet — the machine is away, was never asked, runs a hapi too old to
 * relay, or keeps its own setup for that agent.
 *
 * Pure Kotlin so JVM tests pin the precedence without Compose (P6t E).
 */

/** How a chip reads: reachable, not reachable, or nothing to say yet. */
enum class ModelCatalogChipKind { OK, BAD, MUTED }

/** What the words after the machine's name say. Resolved to a string by [modelCatalogChipText]. */
sealed interface ModelCatalogChipNote {
    /** Some agent on the machine reached the gateway: the chip is the machine's name and a tick. */
    data object Reachable : ModelCatalogChipNote

    /** The machine was never asked about this gateway (`reachability[sourceId]` absent, or `checkedAt` null). */
    data object NotCheckedYet : ModelCatalogChipNote

    /** The machine's hapi cannot relay through the hub at all (`!capable`, `machineStatus.old-runner`). */
    data object OldRunner : ModelCatalogChipNote

    /** The machine is away. */
    data object Offline : ModelCatalogChipNote

    /** The machine's hapi does not provision that agent at all (`unsupported`). */
    data object Unsupported : ModelCatalogChipNote

    /** The machine runs that agent on its own settings (`legacy`): the hub's list is not in question. */
    data object OwnSetup : ModelCatalogChipNote

    /** Asked, and not reached: by the probe's own reason code, in the page's words. */
    data class Unavailable(val reasonCode: String?) : ModelCatalogChipNote
}

/** One machine's chip under a model row. */
data class ModelCatalogChip(
    val machineId: String,
    val machineName: String,
    val kind: ModelCatalogChipKind,
    val note: ModelCatalogChipNote,
)

/** The agents a chip decides by: the model's own, since the settings page shows every agent's models. */
private val ModelCatalogModel.decidingAgents: List<String>
    get() = agents

/**
 * What [machine] can do with [model] (web `chipForMachine`), in that order:
 *
 * 1. a hapi that cannot relay says so before anything else (`old-runner`);
 * 2. a machine that is away says that;
 * 3. an agent this machine does not provision for (or runs on its own settings)
 *    says so, and when that is every agent of the model the chip says so;
 * 4. a gateway never probed here is "not checked yet";
 * 5. a single reachable agent is the tick; otherwise the worst result decides,
 *    a wrong key first and a machine that cannot connect second.
 */
fun modelCatalogChip(machine: ModelCatalogMachineStatus, model: ModelCatalogModel): ModelCatalogChip {
    fun chip(kind: ModelCatalogChipKind, note: ModelCatalogChipNote) =
        ModelCatalogChip(machineId = machine.machineId, machineName = machine.name, kind = kind, note = note)

    if (!machine.capable) return chip(ModelCatalogChipKind.MUTED, ModelCatalogChipNote.OldRunner)
    if (!machine.online) return chip(ModelCatalogChipKind.MUTED, ModelCatalogChipNote.Offline)
    val agents = model.decidingAgents
    // An agent the hub does not provision on this machine says so; the others decide.
    val deciding = agents.filter { agent -> statusOf(machine, agent) != "legacy" && statusOf(machine, agent) != "unsupported" }
    if (deciding.isEmpty()) {
        val status = statusOf(machine, agents.firstOrNull() ?: "claude")
        return chip(
            ModelCatalogChipKind.MUTED,
            if (status == "unsupported") ModelCatalogChipNote.Unsupported else ModelCatalogChipNote.OwnSetup,
        )
    }
    val reachability = machine.reachability[model.sourceId]
        ?: return chip(ModelCatalogChipKind.MUTED, ModelCatalogChipNote.NotCheckedYet)
    if (reachability.checkedAt == null) return chip(ModelCatalogChipKind.MUTED, ModelCatalogChipNote.NotCheckedYet)
    val results = deciding.map { agent -> agent to resultOf(reachability, agent) }
    if (results.any { (_, result) -> result?.state == "reachable" }) return chip(ModelCatalogChipKind.OK, ModelCatalogChipNote.Reachable)
    // A wrong key is the thing to fix first; then a machine that cannot connect.
    val worst = results.firstOrNull { (_, result) -> result?.state == "unauthorized" }?.second
        ?: results.firstOrNull { (_, result) -> result?.state == "unreachable" }?.second
        ?: results.firstOrNull()?.second
    return chip(ModelCatalogChipKind.BAD, ModelCatalogChipNote.Unavailable(worst?.reasonCode))
}

/** One chip per machine, in the page's order (web `machinesInOrder.map(...)`). */
fun modelCatalogChips(machines: List<ModelCatalogMachineStatus>, model: ModelCatalogModel): List<ModelCatalogChip> =
    machines.map { machine -> modelCatalogChip(machine, model) }

/**
 * The agents whose key may sit on a machine for [source] (web
 * `AGENTS.filter((agent) => source[agent] !== undefined)`): the card places the
 * key of an agent the hub read the gateway for, and one line per agent — a
 * gateway that both Claude Code and dsh use has two, even when both point at
 * the same machines.
 */
fun modelCatalogKeyHolderAgents(source: ModelCatalogSourceView): List<String> =
    listOfNotNull("claude".takeIf { source.claude != null }, "dsh".takeIf { source.dsh != null })

/**
 * The machines that hold a key of [sourceId] for [agent] (web `keyHoldersOf`),
 * in the hub's machine order: `holds.claude` is the single gateway Claude Code
 * is set to on that machine, `holds.dsh` every gateway dsh has a route to —
 * so dsh's key of one gateway can sit on several machines and Claude's on one
 * per machine. The two are never mixed: a machine that holds it for one agent
 * says nothing about the other (P6w).
 */
fun modelCatalogKeyHolders(
    machines: List<ModelCatalogMachineStatus>,
    sourceId: String,
    agent: String,
): List<ModelCatalogMachineStatus> = machines.filter { machine ->
    if (agent == "dsh") sourceId in machine.holds.dsh else machine.holds.claude == sourceId
}

/**
 * Whether a key holder is there to answer: **online alone** — the hub read the
 * machine and its runner is connected. Its relay is another question (that one
 * decides whether a *call* can be relayed, not whether the key exists) and the
 * holder line never mixes it in: a machine whose relay is down still holds the
 * key, so the card says so and the model row's chip is where the relay shows
 * up. P6w's rule for A.
 */
fun modelCatalogKeyHolderOnline(machine: ModelCatalogMachineStatus): Boolean = machine.online

private fun statusOf(machine: ModelCatalogMachineStatus, agent: String): String =
    if (agent == "dsh") machine.dsh.status else machine.claude.status

private fun resultOf(
    reachability: app.hapi.protocol.wire.ModelCatalogReachabilityView,
    agent: String,
) = if (agent == "dsh") reachability.dsh else reachability.claude

/**
 * What a group is for on its machine (web `GroupBadges`): which agent uses it,
 * whether it is dsh's fixed (default) route, which of the machine's own routes
 * lead to it, and the other machines that have it as a group too.
 */
data class CatalogCardPlacement(
    val machine: ModelCatalogMachineStatus,
    val agents: List<String>,
    val fixed: Boolean,
    val routes: List<String>,
    val alsoOn: List<ModelCatalogMachineStatus>,
)

/**
 * One heading of the grouped list: a machine's groups, or — with a null
 * [machine] — the gateways that are no machine's group (web `sections`).
 */
data class CatalogMachineSection(
    val key: String,
    val machine: ModelCatalogMachineStatus?,
    /** sourceId → what that machine uses the gateway for. */
    val placements: Map<String, CatalogCardPlacement>,
    /** The catalog gateways of this section, in the catalog's order. */
    val sourceIds: List<String>,
    /** dsh routes of this machine whose key the runner could not read: no gateway behind them. */
    val own: List<ModelCatalogGroupView>,
)

/**
 * The list grouped per machine, as the hub describes it (web `ModelCatalogList`
 * `sections`): every gateway under the first machine that has it as a group,
 * with what that machine uses it for; a gateway that is no machine's group
 * comes last, apart. Null when no machine said anything of the kind — a hub of
 * an earlier build, whose list is one flat run of gateways.
 */
fun catalogMachineSections(
    sources: List<ModelCatalogSourceView>,
    machines: List<ModelCatalogMachineStatus>,
): List<CatalogMachineSection>? {
    if (machines.none { it.groups != null }) return null
    val placements = LinkedHashMap<String, CatalogCardPlacement>()
    val alsoOn = mutableMapOf<String, MutableList<ModelCatalogMachineStatus>>()
    for (machine in machines) {
        if (machine.gone == true) continue
        for (group in machine.groups.orEmpty()) {
            val sourceId = group.sourceId ?: continue
            val found = placements[sourceId]
            if (found != null) {
                alsoOn.getOrPut(sourceId) { mutableListOf() } += machine
            } else {
                placements[sourceId] = CatalogCardPlacement(
                    machine = machine,
                    agents = group.agents,
                    fixed = group.dsh?.fixed == true,
                    routes = group.dsh?.routes.orEmpty(),
                    alsoOn = emptyList(),
                )
            }
        }
    }
    val placed = placements.mapValues { (id, placement) ->
        placement.copy(alsoOn = alsoOn[id].orEmpty())
    }
    val ofMachines = machines
        .filter { it.gone != true }
        .map { machine ->
            CatalogMachineSection(
                key = machine.machineId,
                machine = machine,
                placements = placed.filterValues { it.machine.machineId == machine.machineId },
                sourceIds = sources.filter { placed[it.id]?.machine?.machineId == machine.machineId }.map { it.id },
                own = machine.groups.orEmpty().filter { it.sourceId == null },
            )
        }
        .filter { it.sourceIds.isNotEmpty() || it.own.isNotEmpty() }
    val unassignedIds = sources.filter { it.id !in placed }.map { it.id }
    val unassigned = unassignedIds.takeIf { it.isNotEmpty() }?.let { ids ->
        CatalogMachineSection(
            key = UNASSIGNED_SECTION_KEY,
            machine = null,
            placements = emptyMap(),
            sourceIds = ids,
            own = emptyList(),
        )
    }
    return ofMachines + listOfNotNull(unassigned)
}

/** The key of the section that holds the gateways no machine calls a group of its own. */
const val UNASSIGNED_SECTION_KEY: String = "unassigned"
