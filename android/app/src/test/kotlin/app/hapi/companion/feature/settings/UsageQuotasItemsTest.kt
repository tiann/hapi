package app.hapi.companion.feature.settings

import app.hapi.companion.ui.theme.HapiPalette
import app.hapi.companion.ui.theme.HapiTokensLight
import app.hapi.protocol.wire.AgentQuotaAccount
import app.hapi.protocol.wire.UsageMachineQuotas
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * The rows the usage page's quota card lists (web `usage.tsx`
 * `visibleQuotaItems`), the colors of its bars (`quotaBarColorClass`) and the
 * titles of its accounts (`AGENT_LABELS`), against what that page does.
 */
class UsageQuotasItemsTest {
    private val unsupported = "Update the runner on this machine to view CLI account quotas."

    private fun machine(
        id: String,
        name: String = id,
        supported: Boolean = true,
        error: String? = null,
        vararg accounts: AgentQuotaAccount,
    ) = UsageMachineQuotas(machineId = id, machineName = name, supported = supported, accounts = accounts.toList(), error = error)

    private fun account(agent: String, available: Boolean = true, status: String = "ok") =
        AgentQuotaAccount(agent = agent, available = available, status = status, buckets = emptyList())

    private fun quotas(vararg machines: UsageMachineQuotas) = quotaItems(machines.toList(), unsupported)

    @Test
    fun `a machine that cannot report is one row, named by its name`() {
        val items = quotas(machine("m1", name = "Laptop", supported = false, error = "boom"))
        assertEquals(listOf(QuotaItem.MachineError("Laptop", unsupported)), items)
    }

    @Test
    fun `a machine is its id when it has no name`() {
        assertEquals(listOf(QuotaItem.MachineError("m1", unsupported)), quotas(machine("m1", name = "", supported = false)))
    }

    @Test
    fun `an error with no accounts is a row - the runner's words, or the unsupported sentence for an RPC it does not know`() {
        assertEquals(
            listOf(QuotaItem.MachineError("Laptop", "runner offline")),
            quotas(machine("m1", name = "Laptop", error = "runner offline")),
        )
        assertEquals(
            listOf(QuotaItem.MachineError("Laptop", unsupported)),
            quotas(machine("m1", name = "Laptop", error = "RPC method not available")),
        )
    }

    @Test
    fun `an error beside accounts leaves the accounts up`() {
        val claude = account("claude")
        assertEquals(
            listOf(QuotaItem.Account(claude, machineLabel = null)),
            quotas(machine("m1", error = "partial", accounts = arrayOf(claude))),
        )
    }

    @Test
    fun `an account that is not installed is left out`() {
        val items = quotas(machine("m1", accounts = arrayOf(account("claude"), account("codex", available = false, status = "unavailable"), account("gemini", available = false, status = "error"))))
        assertEquals(listOf("claude", "gemini"), items.map { (it as QuotaItem.Account).account.agent })
    }

    @Test
    fun `the machine is named with each account only while there are several`() {
        val claude = account("claude")
        assertEquals(listOf(QuotaItem.Account(claude, machineLabel = null)), quotas(machine("m1", name = "Laptop", accounts = arrayOf(claude))))
        assertEquals(
            listOf(QuotaItem.Account(claude, machineLabel = "Laptop"), QuotaItem.MachineError("m2", unsupported)),
            quotas(machine("m1", name = "Laptop", accounts = arrayOf(claude)), machine("m2", name = "", supported = false)),
        )
    }

    @Test
    fun `a machine with nothing to say is left out`() {
        assertTrue(quotas(machine("m1")).isEmpty())
        assertTrue(quotas().isEmpty())
    }

    @Test
    fun `bars are red with 5 percent or less left, amber up to 20, the link color beyond`() {
        val link = HapiTokensLight.link
        assertEquals(HapiPalette.red500, quotaBarColor(0.0, link))
        assertEquals(HapiPalette.red500, quotaBarColor(5.0, link))
        assertEquals(HapiPalette.amber500, quotaBarColor(5.01, link))
        assertEquals(HapiPalette.amber500, quotaBarColor(20.0, link))
        assertEquals(link, quotaBarColor(20.01, link))
        assertEquals(link, quotaBarColor(100.0, link))
    }

    @Test
    fun `accounts are titled as the web titles them`() {
        assertEquals("Claude Code", agentTitle("claude"))
        assertEquals("Antigravity (agy)", agentTitle("agy"))
        assertEquals("Codex", agentTitle("codex"))
        // An agent the flavors do not know is its id, as on the web.
        assertEquals("future-cli", agentTitle("future-cli"))
    }
}
