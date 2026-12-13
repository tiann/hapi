package app.hapi.companion.feature.settings

import android.app.Application
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.R
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.ModelCallAuditResponse
import app.hapi.protocol.wire.ModelCallCounters
import app.hapi.protocol.wire.ModelCatalogGroupDsh
import app.hapi.protocol.wire.ModelCatalogGroupView
import app.hapi.protocol.wire.ModelCatalogMachineAgentView
import app.hapi.protocol.wire.ModelCatalogMachineHolds
import app.hapi.protocol.wire.ModelCatalogMachineStatus
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogReachabilityView
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.ProbeModelSourceResult
import kotlin.test.Test
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.RobolectricTestRunner

/**
 * P6t B: what the model page says of a machine's reach, of a machine's groups,
 * and of the calls the hub's entry turned away — the native twin of
 * `ModelCatalogList.tsx` (`chipForMachine`, `GroupBadges`, `shownCount`),
 * `ModelCatalogMachines.tsx`'s headings, and `ModelCatalogCalls.tsx`.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = Application::class)
class ModelCatalogP6tTest {
    @get:Rule val compose = createComposeRule()

    private val app: Application get() = ApplicationProvider.getApplicationContext()

    private fun word(id: Int, vararg args: Any): String = app.getString(id, *args)

    private fun groups(count: Int): String = app.resources.getQuantityString(R.plurals.settings_models_group_count, count, count)

    // ----------------------------------------------------------- fixtures --

    private val primary = ModelCatalogSourceView(id = "src_1", name = "Primary", baseUrl = "https://llm.example.test/v1")
    private val backup = ModelCatalogSourceView(id = "src_2", name = "Backup", baseUrl = "https://backup.example.test/v1")

    private fun model(id: String, sourceId: String, shown: Boolean, name: String? = null) = ModelCatalogModel(
        id = id,
        sourceId = sourceId,
        model = id,
        name = name,
        agents = listOf("claude", "dsh"),
        shownInPicker = shown,
    )

    private fun reachable() = ProbeModelSourceResult(state = "reachable", reasonCode = "ok")
    private fun unauthorized() = ProbeModelSourceResult(state = "unauthorized", reasonCode = "http-401")

    private fun machine(
        id: String,
        name: String,
        online: Boolean = true,
        capable: Boolean = true,
        groups: List<ModelCatalogGroupView>? = null,
        reachability: Map<String, ModelCatalogReachabilityView> = emptyMap(),
    ) = ModelCatalogMachineStatus(
        machineId = id,
        name = name,
        online = online,
        capable = capable,
        collectedAt = 1L,
        relayConnected = online,
        claude = ModelCatalogMachineAgentView(status = "managed"),
        dsh = ModelCatalogMachineAgentView(status = "routes"),
        holds = ModelCatalogMachineHolds(claude = "src_1", dsh = listOf("src_1")),
        reachability = reachability,
        groups = groups,
    )

    private fun status(
        machines: List<ModelCatalogMachineStatus>,
        models: List<ModelCatalogModel> = listOf(model("m1", "src_1", shown = true), model("m2", "src_1", shown = false)),
        sources: List<ModelCatalogSourceView> = listOf(primary),
    ) = ModelCatalogStatusResponse(
        disabled = false,
        catalog = ModelCatalogSnapshot(sources = sources, models = models),
        machines = machines,
    )

    private fun mount(state: ModelCatalogScreenState) {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false) {
                SettingsModelsContent(
                    state = state,
                    onBack = {},
                    onRetry = {},
                    onToggleModelShown = { _, _ -> },
                    onToggleManyShown = { _, _ -> },
                    onRenameSource = { _, _ -> },
                    onSetSourceAddress = { _, _ -> },
                    onSetSourceFastModel = { _, _ -> },
                    onSetSourceContext1m = { _, _ -> },
                    onDiscoverSource = {},
                    onDeleteSource = {},
                    onAddModel = { _, _, _ -> },
                    onRenameModel = { _, _ -> },
                    onDeleteModel = {},
                    onRecollectMachine = {},
                    onRecollectAll = {},
                    onProbeMachine = {},
                    onForgetMachine = {},
                    onAcknowledgeUnreadable = {},
                    onDisableCatalog = {},
                    onSelectCallsMachine = {},
                    onRefreshCalls = {},
                )
            }
        }
        compose.waitForIdle()
    }

    // ------------------------------------------------------------- chips --

    @Test
    fun `each model says what every machine can do with it`() {
        val home = machine(
            "m-home",
            "Home",
            reachability = mapOf("src_1" to ModelCatalogReachabilityView(claude = reachable(), dsh = reachable(), checkedAt = 5L)),
        )
        val office = machine(
            "m-office",
            "Office",
            reachability = mapOf("src_1" to ModelCatalogReachabilityView(claude = unauthorized(), dsh = unauthorized(), checkedAt = 5L)),
        )
        mount(ModelCatalogScreenState(loading = false, status = status(listOf(home, office))))

        // One chip per machine under every model row of the gateway.
        compose.onAllNodesWithTag("model-chip-m-home")[0].assertExists()
        compose.onAllNodesWithText(word(R.string.settings_models_chip_ok, "Home"))[0].assertExists()
        // The machine's name, a cross, and why: a wrong key is the thing to fix first (web `formatChipUnavailableReason`).
        compose.onAllNodesWithText(
            word(R.string.settings_models_chip_bad, "Office", word(R.string.settings_models_chip_reason_bad_key)),
        )[0].assertExists()
    }

    @Test
    fun `a machine never asked and one on an old hapi say so instead of a cross`() {
        val home = machine("m-home", "Home")
        val old = machine("m-old", "Attic", capable = false)
        val away = machine("m-away", "Cabin", online = false)
        mount(ModelCatalogScreenState(loading = false, status = status(listOf(home, old, away))))

        compose.onAllNodesWithText(
            word(R.string.settings_models_chip_muted, "Home", word(R.string.settings_models_chip_not_checked)),
        )[0].assertExists()
        compose.onAllNodesWithText(
            word(R.string.settings_models_chip_muted, "Attic", word(R.string.settings_models_chip_old_runner)),
        )[0].assertIsDisplayed()
        compose.onAllNodesWithText(
            word(R.string.settings_models_chip_muted, "Cabin", word(R.string.settings_models_chip_offline)),
        )[0].assertExists()
    }

    // ---------------------------------------------------------- grouping --

    @Test
    fun `gateways are grouped under the machine's own groups, with what each group is for`() {
        val home = machine(
            "m-home",
            "Home",
            groups = listOf(
                ModelCatalogGroupView(
                    sourceId = "src_1",
                    name = "Primary",
                    agents = listOf("claude", "dsh"),
                    dsh = ModelCatalogGroupDsh(fixed = true, routes = listOf("primary-route")),
                    models = 2,
                ),
            ),
        )
        mount(
            ModelCatalogScreenState(
                loading = false,
                status = status(listOf(home), sources = listOf(primary, backup)),
            ),
        )

        compose.onNodeWithTag("catalog-section-m-home").assertIsDisplayed()
        compose.onNodeWithTag("catalog-section-count-m-home").assertTextEquals(groups(1))
        // What the group is for: both agents, dsh's default route, and the route that leads here.
        compose.onNodeWithText(word(R.string.settings_models_group_both)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.settings_models_group_dsh_default)).assertIsDisplayed()
        compose.onNodeWithText(word(R.string.settings_models_group_dsh_routes, "primary-route")).assertIsDisplayed()
        // A gateway that is no machine's group still appears, apart, so it can be ticked.
        compose.onNodeWithTag("catalog-section-$UNASSIGNED_SECTION_KEY").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("gateway-fold-src_2").performScrollTo().assertIsDisplayed()
    }

    @Test
    fun `a folded gateway keeps its heading and its count and drops its body`() {
        mount(
            ModelCatalogScreenState(
                loading = false,
                status = status(listOf(machine("m-home", "Home", groups = emptyList()))),
            ),
        )

        compose.onNodeWithTag("gateway-body-src_1").performScrollTo().assertIsDisplayed()
        compose.onNodeWithTag("gateway-fold-src_1").performScrollTo().performSemanticsAction(SemanticsActions.OnClick)
        compose.waitForIdle()

        compose.onAllNodesWithTag("gateway-body-src_1").assertCountEquals(0)
        compose.onNodeWithTag("gateway-count-src_1", useUnmergedTree = true).assertExists()
        // Ticked of all: one of the two models is in the picker, whatever the search shows.
        compose.onNodeWithText(word(R.string.settings_models_shown_count, 1, 2)).assertExists()
    }

    @Test
    fun `a hub that says nothing of groups keeps the flat list`() {
        mount(ModelCatalogScreenState(loading = false, status = status(listOf(machine("m-home", "Home")))))

        compose.onAllNodesWithTag("catalog-section-m-home").assertCountEquals(0)
        compose.onNodeWithTag("gateway-fold-src_1").assertIsDisplayed()
    }

    // ------------------------------------------------------------- calls --

    @Test
    fun `the calls section says what it is about and how much was turned away in the last hour`() {
        val machine = machine("m-home", "Home")
        mount(
            ModelCatalogScreenState(
                loading = false,
                status = status(listOf(machine)),
                selectedCallsMachineId = "m-home",
                callsByMachine = mapOf(
                    "m-home" to ModelCallsAuditState(
                        loading = false,
                        response = ModelCallAuditResponse(
                            retainedDays = 7,
                            refusedWithoutToken = ModelCallCounters(total = 12, lastHour = 3),
                            rateLimited = ModelCallCounters(total = 4, lastHour = 1),
                        ),
                    ),
                ),
            ),
        )

        compose.onNodeWithTag("model-calls-description").assertExists()
        compose.onNodeWithText(word(R.string.settings_models_calls_counters, 12, 4, 3, 1)).assertExists()
    }

    @Test
    fun `a counter that never carried an hour reads zero rather than an invented number`() {
        val machine = machine("m-home", "Home")
        mount(
            ModelCatalogScreenState(
                loading = false,
                status = status(listOf(machine)),
                selectedCallsMachineId = "m-home",
                callsByMachine = mapOf(
                    "m-home" to ModelCallsAuditState(
                        loading = false,
                        response = ModelCallAuditResponse(
                            refusedWithoutToken = ModelCallCounters(total = 7),
                        ),
                    ),
                ),
            ),
        )

        compose.onNodeWithTag("model-calls-blocked").assertExists()
        compose.onNodeWithText(word(R.string.settings_models_calls_counters, 7, 0, 0, 0)).assertExists()
    }
}
