package app.hapi.companion.feature.settings

import app.hapi.companion.R
import app.hapi.protocol.wire.ModelCatalogGroupDsh
import app.hapi.protocol.wire.ModelCatalogGroupView
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogReachabilityView
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ProbeModelSourceResult
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * P6t B, without Compose: the precedence of the per-machine chip (web
 * `chipForMachine`) and the shape of the per-machine sections (web
 * `ModelCatalogList` `sections`).
 */
class ModelCatalogP6tChipsTest {

    private val model = ModelCatalogModel(
        id = "m1",
        sourceId = "src_1",
        model = "m1",
        agents = listOf("claude", "dsh"),
    )

    private fun reachable() = ProbeModelSourceResult(state = "reachable", reasonCode = "ok")
    private fun unauthorized() = ProbeModelSourceResult(state = "unauthorized", reasonCode = "http-401")
    private fun unreachable() = ProbeModelSourceResult(state = "unreachable", reasonCode = "network")

    private fun machine(
        id: String = "m-home",
        name: String = "Home",
        online: Boolean = true,
        capable: Boolean = true,
        claudeStatus: String = "managed",
        dshStatus: String = "routes",
        reachability: Map<String, ModelCatalogReachabilityView> = emptyMap(),
        groups: List<ModelCatalogGroupView>? = null,
    ) = ModelCatalogMachineStatus(
        machineId = id,
        name = name,
        online = online,
        capable = capable,
        collectedAt = 1L,
        relayConnected = online,
        claude = ModelCatalogMachineAgentView(status = claudeStatus),
        dsh = ModelCatalogMachineAgentView(status = dshStatus),
        reachability = reachability,
        groups = groups,
    )

    private fun source(id: String) = ModelCatalogSourceView(id = id, name = id, baseUrl = "https://$id.example.test")

    // ------------------------------------------------------------- chips --

    @Test
    fun `a hapi that cannot relay and a machine that is away say so first`() {
        val old = modelCatalogChip(machine(capable = false), model)
        assertEquals(ModelCatalogChipKind.MUTED, old.kind)
        assertEquals(ModelCatalogChipNote.OldRunner, old.note)

        val away = modelCatalogChip(machine(online = false), model)
        assertEquals(ModelCatalogChipKind.MUTED, away.kind)
        assertEquals(ModelCatalogChipNote.Offline, away.note)
    }

    @Test
    fun `a machine that runs the agent on its own settings or not at all has nothing to decide`() {
        val own = modelCatalogChip(machine(claudeStatus = "legacy", dshStatus = "legacy"), model)
        assertEquals(ModelCatalogChipKind.MUTED, own.kind)
        assertEquals(ModelCatalogChipNote.OwnSetup, own.note)

        val unsupported = modelCatalogChip(machine(claudeStatus = "unsupported", dshStatus = "unsupported"), model)
        assertEquals(ModelCatalogChipKind.MUTED, unsupported.kind)
        assertEquals(ModelCatalogChipNote.Unsupported, unsupported.note)

        // One agent decides for the model, the other's own setup is not the model's business.
        val mixed = machine(
            claudeStatus = "legacy",
            dshStatus = "routes",
            reachability = mapOf("src_1" to ModelCatalogReachabilityView(dsh = reachable(), claude = reachable(), checkedAt = 1L)),
        )
        assertEquals(ModelCatalogChipKind.OK, modelCatalogChip(mixed, model).kind)
    }

    @Test
    fun `a gateway never probed here is not checked yet`() {
        val never = modelCatalogChip(machine(), model)
        assertEquals(ModelCatalogChipKind.MUTED, never.kind)
        assertEquals(ModelCatalogChipNote.NotCheckedYet, never.note)

        val noMoment = machine(reachability = mapOf("src_1" to ModelCatalogReachabilityView(claude = reachable(), dsh = reachable(), checkedAt = null)))
        assertEquals(ModelCatalogChipNote.NotCheckedYet, modelCatalogChip(noMoment, model).note)
    }

    @Test
    fun `any agent that reaches the gateway is the tick`() {
        val one = machine(reachability = mapOf("src_1" to ModelCatalogReachabilityView(claude = unreachable(), dsh = reachable(), checkedAt = 1L)))
        val chip = modelCatalogChip(one, model)
        assertEquals(ModelCatalogChipKind.OK, chip.kind)
        assertEquals(ModelCatalogChipNote.Reachable, chip.note)
    }

    @Test
    fun `a wrong key is said before a machine that cannot connect`() {
        val both = machine(
            reachability = mapOf(
                "src_1" to ModelCatalogReachabilityView(claude = unreachable(), dsh = unauthorized(), checkedAt = 1L),
            ),
        )
        val chip = modelCatalogChip(both, model)
        assertEquals(ModelCatalogChipKind.BAD, chip.kind)
        assertEquals(ModelCatalogChipNote.Unavailable("http-401"), chip.note)
        assertEquals(R.string.settings_models_chip_reason_bad_key, modelCatalogChipReasonRes("http-401"))
    }

    @Test
    fun `the chip's reason words are the web's own table, and a code it has not learned is the generic one`() {
        assertEquals(R.string.settings_models_chip_reason_bad_key, modelCatalogChipReasonRes("http-403"))
        assertEquals(R.string.settings_models_chip_reason_unreachable, modelCatalogChipReasonRes("timeout"))
        assertEquals(R.string.settings_models_chip_reason_unreachable, modelCatalogChipReasonRes("network"))
        assertEquals(R.string.settings_models_chip_reason_no_key, modelCatalogChipReasonRes("no-key"))
        assertEquals(R.string.settings_models_chip_reason_machine_offline, modelCatalogChipReasonRes("machine-offline"))
        assertEquals(R.string.settings_models_chip_reason_machine_old_runner, modelCatalogChipReasonRes("machine-old-runner"))
        assertEquals(R.string.settings_models_chip_reason_unavailable, modelCatalogChipReasonRes("bad-response"))
        assertEquals(R.string.settings_models_chip_reason_unavailable, modelCatalogChipReasonRes(null))
    }

    @Test
    fun `a hub that says nothing of groups has no sections`() {
        assertNull(catalogMachineSections(listOf(source("src_1")), listOf(machine())))
    }

    // ---------------------------------------------------------- grouping --

    @Test
    fun `a gateway goes under the first machine that has it, and the others are said too`() {
        val home = machine(
            id = "m-home",
            groups = listOf(ModelCatalogGroupView(sourceId = "src_1", name = "Primary", agents = listOf("claude"), dsh = ModelCatalogGroupDsh(fixed = true))),
        )
        val office = machine(
            id = "m-office",
            name = "Office",
            groups = listOf(ModelCatalogGroupView(sourceId = "src_1", name = "Primary", agents = listOf("dsh"))),
        )
        val sections = catalogMachineSections(listOf(source("src_1"), source("src_2")), listOf(home, office))
            ?: error("grouped")

        assertEquals(listOf("m-home", UNASSIGNED_SECTION_KEY), sections.map { it.key })
        val placed = sections.first().placements.getValue("src_1")
        assertEquals("m-home", placed.machine.machineId)
        assertEquals(listOf("claude"), placed.agents)
        assertTrue(placed.fixed)
        assertEquals(listOf("office"), placed.alsoOn.map { "office" })
        // The gateway no machine calls a group of its own comes last, apart.
        assertEquals(listOf("src_2"), sections.last().sourceIds)
        assertNull(sections.last().machine)
    }

    @Test
    fun `a dsh route with no gateway of the catalog stays on its machine as a route of its own`() {
        val home = machine(
            groups = listOf(
                ModelCatalogGroupView(name = "own-route", agents = listOf("dsh"), dsh = ModelCatalogGroupDsh(routes = listOf("own-route"))),
            ),
        )
        val sections = catalogMachineSections(listOf(source("src_1")), listOf(home)) ?: error("grouped")

        assertEquals(listOf("m-home", UNASSIGNED_SECTION_KEY), sections.map { it.key })
        assertEquals(listOf("own-route"), sections.first().own.map { it.name })
        assertEquals(emptyList(), sections.first().sourceIds)
    }

    @Test
    fun `a machine the hub no longer knows places nothing`() {
        val gone = machine(
            id = "m-gone",
            groups = listOf(ModelCatalogGroupView(sourceId = "src_1", name = "Primary", agents = listOf("claude"))),
        ).copy(gone = true)
        val sections = catalogMachineSections(listOf(source("src_1")), listOf(gone)) ?: error("grouped")

        assertEquals(listOf(UNASSIGNED_SECTION_KEY), sections.map { it.key })
        assertEquals(listOf("src_1"), sections.single().sourceIds)
    }
}
