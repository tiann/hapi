package app.hapi.companion.feature.chat

import app.hapi.protocol.catalog.CatalogOption
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The arithmetic of a model picker's rows, as the web's `HappyComposer`
 * decides it (`modelOptions.ts`: `unreachableModelGroups`,
 * `filterModelOptions`, `modelListIsLong`, `foldGatewaysByDefault`). Names
 * are made up.
 */
class ModelPickerListTest {
    private val default = CatalogOption(value = null, label = "Default")

    private fun row(
        value: String,
        label: String = value,
        group: String? = null,
        enabled: Boolean = true,
        reason: String? = null,
        isCurrent: Boolean = false,
    ) = CatalogOption(
        value = value,
        label = label,
        group = group,
        enabled = enabled,
        unavailableReason = if (enabled) null else reason,
        isCurrent = isCurrent,
    )

    // ---------------------------------------------------------- length --

    @Test
    fun `a list is long with more than two gateways, or more than a dozen rows`() {
        val threeGateways = listOf(default, row("a", group = "A"), row("b", group = "B"), row("c", group = "C"))
        assertTrue(ModelPickerList.isLong(threeGateways))

        val twoGateways = listOf(default, row("a", group = "A"), row("b", group = "B"))
        assertFalse(ModelPickerList.isLong(twoGateways), "two gateways and three rows is short")

        // Twelve rows with no gateway at all: still short; the Default row is among the twelve.
        val twelve = listOf(default) + (1..11).map { row("m$it") }
        assertFalse(ModelPickerList.isLong(twelve))
        assertTrue(ModelPickerList.isLong(twelve + row("m12")))
    }

    @Test
    fun `only a row count past a dozen folds the gateways by default - more gateways alone do not`() {
        val threeGatewaysFourRows = listOf(default, row("a", group = "A"), row("b", group = "B"), row("c", group = "C"))
        assertFalse(ModelPickerList.foldsGatewaysByDefault(threeGatewaysFourRows))

        val thirteen = listOf(default, row("h1", group = "Home", isCurrent = true)) + (1..11).map { row("a$it", group = "Away") }
        assertTrue(ModelPickerList.foldsGatewaysByDefault(thirteen))
        assertTrue(ModelPickerList.isLong(thirteen))
    }

    @Test
    fun `gateway sizes count the rows under each gateway in their order, and Default is no gateway's`() {
        val options = listOf(default, row("a", group = "Home"), row("b", group = "Away"), row("c", group = "Home"))
        assertEquals(linkedMapOf("Home" to 2, "Away" to 1), ModelPickerList.gatewaySizes(options))
        assertTrue(ModelPickerList.gatewaySizes(listOf(default, row("x"))).isEmpty())
    }

    // ---------------------------------------------------- unreachable --

    @Test
    fun `the groups in which no model can be used are named with how many each holds and the one reason they share - and no other`() {
        val options = listOf(
            default,
            row("home", group = "Home"),
            row("s1", group = "Gateway B", enabled = false, reason = "network"),
            row("s2", group = "Gateway B", enabled = false, reason = "network"),
            // A route of the machine's own that is no gateway of the list: it belongs to a group all the same.
            row("k1", group = "A proxy on this machine"),
            row("m1", group = "Vendor"),
            row("m2", group = "Vendor", enabled = false, reason = "http-404"),
        )
        assertEquals(
            linkedMapOf("Gateway B" to UnreachableModelGroup(count = 2, reason = "network")),
            ModelPickerList.unreachableGroups(options),
        )
        assertTrue(ModelPickerList.unreachableGroups(emptyList()).isEmpty())
        assertTrue(ModelPickerList.unreachableGroups(listOf(default, row("a", enabled = false, reason = "no-key"))).isEmpty())
    }

    @Test
    fun `a gateway whose greyed rows disagree says how many and not why`() {
        val mixed = listOf(
            default,
            row("q1", group = "Company", enabled = false, reason = "machine-offline"),
            row("q2", group = "Company", enabled = false, reason = "http-401"),
            row("q3", group = "Other", enabled = false, reason = null),
        )
        assertEquals(
            mapOf(
                "Company" to UnreachableModelGroup(count = 2, reason = null),
                "Other" to UnreachableModelGroup(count = 1, reason = null),
            ),
            ModelPickerList.unreachableGroups(mixed),
        )
    }

    // --------------------------------------------------------- filter --

    private val options = listOf(
        default,
        row("src-aaaa:m-1", label = "Vendor M 1", group = "Gateway One", isCurrent = true),
        row("src-bbbb:m-1", label = "vendor m 1 (second)", group = "Gateway Two", enabled = false, reason = "That machine is offline"),
    )

    @Test
    fun `the filter leaves the list as it is while nothing is typed`() {
        assertEquals(options, ModelPickerList.filter(options, ""))
        assertEquals(options, ModelPickerList.filter(options, "   "))
        assertTrue(ModelPickerList.filter(emptyList<CatalogOption>(), "x").isEmpty())
    }

    @Test
    fun `the filter matches a model or a gateway, either way round in case`() {
        assertEquals(listOf("Vendor M 1", "vendor m 1 (second)"), ModelPickerList.filter(options, "VENDOR").map { it.label })
        assertEquals(listOf("vendor m 1 (second)"), ModelPickerList.filter(options, " gateway two ").map { it.label })
        assertEquals(listOf("Vendor M 1"), ModelPickerList.filter(options, "one").map { it.label })
    }

    @Test
    fun `the filter drops Default while filtering, keeps a greyed row that matches, and has nothing when none does`() {
        val two = ModelPickerList.filter(options, "two")
        assertEquals(listOf("vendor m 1 (second)"), two.map { it.label })
        assertFalse(two.single().enabled)
        // "Default" matches its own name and goes all the same: it is no model.
        assertTrue(ModelPickerList.filter(options, "default").isEmpty())
        assertTrue(ModelPickerList.filter(options, "nothing like this").isEmpty())
    }
}
