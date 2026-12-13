package app.hapi.companion.feature.settings

import app.hapi.companion.R
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineHolds
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogSourceClaude
import app.hapi.protocol.wire.ModelCatalogSourceDsh
import app.hapi.protocol.wire.ModelCatalogSourceView
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * P6w A, without Compose: where a gateway's key sits, said per agent.
 *
 * The card used to mix the two answers into one run of chips — `holds.claude`
 * and `holds.dsh` in one list, "online" meaning online *and* relayed. Both were
 * wrong: Claude Code's key is one gateway per machine and dsh's several, and a
 * machine whose relay is down still holds the key. So: one line per agent the
 * gateway was read for, `Online`/`Offline` by each machine's own `online` flag,
 * and a line nobody holds says so instead of vanishing.
 */
class ModelCatalogKeyHoldersTest {

    private fun machine(
        id: String,
        name: String,
        online: Boolean = true,
        relayConnected: Boolean = online,
        claude: String? = null,
        dsh: List<String> = emptyList(),
    ) = ModelCatalogMachineStatus(
        machineId = id,
        name = name,
        online = online,
        capable = true,
        collectedAt = 1L,
        relayConnected = relayConnected,
        claude = ModelCatalogMachineAgentView(status = "managed"),
        dsh = ModelCatalogMachineAgentView(status = "routes"),
        holds = ModelCatalogMachineHolds(claude = claude, dsh = dsh),
    )

    private fun source(
        id: String = "src_1",
        claude: Boolean = true,
        dsh: Boolean = true,
    ) = ModelCatalogSourceView(
        id = id,
        name = id,
        baseUrl = "https://$id.example.test",
        claude = if (claude) ModelCatalogSourceClaude(authEnvName = "ANTHROPIC_BASE_URL") else null,
        dsh = if (dsh) ModelCatalogSourceDsh() else null,
    )

    // ------------------------------------------------------- which agents --

    @Test
    fun `a gateway both agents use has a line for each`() {
        assertEquals(listOf("claude", "dsh"), modelCatalogKeyHolderAgents(source()))
    }

    @Test
    fun `a gateway only one agent was read for has one line`() {
        assertEquals(listOf("claude"), modelCatalogKeyHolderAgents(source(dsh = false)))
        assertEquals(listOf("dsh"), modelCatalogKeyHolderAgents(source(claude = false)))
        assertEquals(emptyList(), modelCatalogKeyHolderAgents(source(claude = false, dsh = false)))
    }

    // ---------------------------------------------------------- who holds --

    @Test
    fun `claude's key is the one machine set to that gateway`() {
        val machines = listOf(
            machine("home", "Home", claude = "src_1"),
            machine("work", "Work", claude = "src_2"),
        )
        assertEquals(listOf("home"), modelCatalogKeyHolders(machines, "src_1", "claude").map { it.machineId })
    }

    @Test
    fun `dsh's key is every machine with a route to the gateway`() {
        val machines = listOf(
            machine("home", "Home", dsh = listOf("src_1", "src_2")),
            machine("work", "Work", dsh = listOf("src_2")),
            machine("laptop", "Laptop", dsh = listOf("src_1")),
        )
        assertEquals(
            listOf("home", "laptop"),
            modelCatalogKeyHolders(machines, "src_1", "dsh").map { it.machineId },
        )
    }

    @Test
    fun `the two agents are never mixed`() {
        // dsh has a route to the gateway here; Claude Code is set to another one.
        val machines = listOf(machine("home", "Home", claude = "src_2", dsh = listOf("src_1")))
        assertEquals(emptyList(), modelCatalogKeyHolders(machines, "src_1", "claude"))
        assertEquals(listOf("home"), modelCatalogKeyHolders(machines, "src_1", "dsh").map { it.machineId })
        // And the other way round.
        val other = listOf(machine("work", "Work", claude = "src_1", dsh = listOf("src_2")))
        assertEquals(listOf("work"), modelCatalogKeyHolders(other, "src_1", "claude").map { it.machineId })
        assertEquals(emptyList(), modelCatalogKeyHolders(other, "src_1", "dsh"))
    }

    @Test
    fun `a machine with no key of this gateway holds nothing`() {
        val machines = listOf(machine("home", "Home", claude = "src_2", dsh = emptyList()))
        assertTrue(modelCatalogKeyHolders(machines, "src_1", "claude").isEmpty())
        assertTrue(modelCatalogKeyHolders(machines, "src_1", "dsh").isEmpty())
    }

    // --------------------------------------------------------- online/away --

    @Test
    fun `online is the machine's own flag and nothing else`() {
        // A machine whose relay is down still holds its key: the card says so.
        val relayDown = machine("home", "Home", online = true, relayConnected = false, claude = "src_1")
        assertTrue(modelCatalogKeyHolderOnline(relayDown))
        assertEquals(R.string.settings_models_machine_online, modelCatalogKeyHolderStateRes(relayDown))
    }

    @Test
    fun `an away machine reads offline`() {
        val away = machine("home", "Home", online = false, relayConnected = true, claude = "src_1")
        assertEquals(false, modelCatalogKeyHolderOnline(away))
        assertEquals(R.string.settings_models_machine_offline, modelCatalogKeyHolderStateRes(away))
    }

    @Test
    fun `every holder is listed, online or away, in the hub's machine order`() {
        val machines = listOf(
            machine("home", "Home", online = true, claude = "src_1"),
            machine("work", "Work", online = false, claude = "src_1"),
        )
        val holders = modelCatalogKeyHolders(machines, "src_1", "claude")
        assertEquals(listOf("Home", "Work"), holders.map { it.name })
        assertEquals(
            listOf(R.string.settings_models_machine_online, R.string.settings_models_machine_offline),
            holders.map { modelCatalogKeyHolderStateRes(it) },
        )
    }

    // -------------------------------------------------------------- words --

    @Test
    fun `an agent is named the way the page names its flavour`() {
        assertEquals(R.string.settings_models_flavor_claude, modelCatalogAgentLabelRes("claude"))
        assertEquals(R.string.settings_models_flavor_dsh, modelCatalogAgentLabelRes("dsh"))
    }
}
