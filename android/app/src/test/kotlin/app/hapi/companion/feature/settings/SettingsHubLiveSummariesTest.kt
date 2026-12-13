package app.hapi.companion.feature.settings

import androidx.compose.material3.Surface
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import app.hapi.companion.Routes
import app.hapi.companion.ui.theme.HapiTheme
import app.hapi.protocol.wire.Machine
import app.hapi.protocol.wire.ModelCatalogModel
import app.hapi.protocol.wire.ModelCatalogSnapshot
import app.hapi.protocol.wire.ModelCatalogSourceView
import app.hapi.protocol.wire.ModelCatalogStatusResponse
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import app.hapi.protocol.wire.UsageSummaryRange
import app.hapi.protocol.wire.UsageSummaryResponse
import app.hapi.protocol.wire.UsageSummaryTotals
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * The hub index's live summaries (web `SettingsNav.tsx`'s `summaries`, made
 * live from each page's own prefs and queries): the five values read off the
 * pages' data, the owner gate on the three owner-only queries, their stale
 * policy, and the static description every row keeps when there is nothing
 * to show.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "en-rUS-w412dp-h900dp", application = android.app.Application::class)
class SettingsHubLiveSummariesTest {
    @get:Rule val compose = createComposeRule()

    // ------------------------------------------------------------ fixtures --

    private fun machine(id: String) = Machine(
        id = id,
        namespace = "default",
        seq = 1,
        createdAt = 0,
        updatedAt = 0,
        active = true,
        activeAt = 0,
        metadataVersion = 0,
        runnerStateVersion = 0,
    )

    private fun catalog(shown: Int, total: Int, gateways: Int) = ModelCatalogStatusResponse(
        catalog = ModelCatalogSnapshot(
            sources = (1..gateways).map { ModelCatalogSourceView(id = "s$it", name = "Gateway $it", baseUrl = "https://gw$it.example") },
            models = (1..total).map {
                ModelCatalogModel(id = "m$it", sourceId = "s1", model = "model-$it", shownInPicker = it <= shown)
            },
        ),
    )

    private fun storage(bytes: Long) = SqliteStorageUsageResponse(
        path = "/hub/nodebook.db",
        databaseBytes = bytes - 700,
        walBytes = 600,
        shmBytes = 100,
        totalBytes = bytes,
    )

    private fun usage(tokens: Long) = UsageSummaryResponse(
        range = UsageSummaryRange(),
        totals = UsageSummaryTotals(
            inputTokens = 1,
            outputTokens = 2,
            cacheReadTokens = 3,
            cacheCreationTokens = 4,
            totalTokens = tokens,
            uncachedTokens = 5,
            requests = 6,
            sessions = 7,
        ),
        daily = emptyList(),
        byAgent = emptyList(),
        byModel = emptyList(),
        updatedAt = 0,
    )

    // ----------------------------------------------------------- the values --

    @Test
    fun `all five summaries read the pages' own data`() {
        val live = settingsHubLiveData(
            voice = VoiceSettings(backend = "gemini-live"),
            machines = listOf(machine("m1"), machine("m2")),
            models = catalog(shown = 2, total = 5, gateways = 3),
            storage = storage(bytes = 87_300),
            usage = usage(tokens = 4_560_000),
        )

        assertEquals("gemini-live", live.voiceBackend)
        assertEquals(2, live.machineCount)
        assertEquals(2, live.modelsShown)
        assertEquals(3, live.gatewayCount)
        assertEquals(87_300L, live.storageBytes)
        assertEquals(4_560_000L, live.totalTokens)
    }

    @Test
    fun `every summary falls back to nothing when its page has no data`() {
        val live = settingsHubLiveData(
            voice = VoiceSettings(backend = null),
            machines = emptyList(),
            models = null,
            storage = null,
            usage = null,
        )

        assertNull(live.voiceBackend)
        assertNull(live.machineCount)
        assertNull(live.modelsShown)
        assertNull(live.gatewayCount)
        assertNull(live.storageBytes)
        assertNull(live.totalTokens)
    }

    @Test
    fun `a blank voice backend and a catalog with no gateways are no data either`() {
        val live = settingsHubLiveData(
            voice = VoiceSettings(backend = "  "),
            machines = emptyList(),
            models = ModelCatalogStatusResponse(catalog = ModelCatalogSnapshot()),
            storage = null,
            usage = null,
        )

        assertNull(live.voiceBackend)
        assertNull(live.modelsShown)
        assertNull(live.gatewayCount)
    }

    // ---------------------------------------------------------- owner gate --

    @Test
    fun `a non-owner asks the owner-only pages for nothing`() = runTest {
        var modelCalls = 0
        var storageCalls = 0
        var usageCalls = 0
        val loader = SettingsHubSummaryLoader(
            isOwner = false,
            fetchModels = { modelCalls++; catalog(1, 1, 1) },
            fetchStorage = { storageCalls++; storage(1) },
            fetchUsage = { usageCalls++; usage(1) },
        )

        loader.load()

        assertEquals(0, modelCalls)
        assertEquals(0, storageCalls)
        assertEquals(0, usageCalls)
        assertNull(loader.data.value.models)
        assertNull(loader.data.value.storage)
        assertNull(loader.data.value.usage)
    }

    @Test
    fun `an owner reads models, storage and usage once each`() = runTest {
        var modelCalls = 0
        var storageCalls = 0
        var usageCalls = 0
        val loader = SettingsHubSummaryLoader(
            isOwner = true,
            fetchModels = { modelCalls++; catalog(shown = 2, total = 5, gateways = 3) },
            fetchStorage = { storageCalls++; storage(87_300) },
            fetchUsage = { usageCalls++; usage(4_560_000) },
        )

        loader.load()

        assertEquals(1, modelCalls)
        assertEquals(1, storageCalls)
        assertEquals(1, usageCalls)
        assertNotNull(loader.data.value.models)
        assertNotNull(loader.data.value.storage)
        assertEquals(87_300L, loader.data.value.storage?.totalBytes)
        assertEquals(4_560_000L, loader.data.value.usage?.totals?.totalTokens)
    }

    @Test
    fun `a failed refresh keeps the last snapshot, the pages' stale policy`() = runTest {
        var offline = false
        val loader = SettingsHubSummaryLoader(
            isOwner = true,
            fetchModels = { if (offline) error("offline") else catalog(shown = 2, total = 5, gateways = 3) },
            fetchStorage = { if (offline) error("offline") else storage(87_300) },
            fetchUsage = { if (offline) error("offline") else usage(4_560_000) },
        )

        loader.load()
        assertNotNull(loader.data.value.models)

        offline = true
        loader.load()

        // The reason belongs to the pages; here the figure simply stays up.
        assertNotNull(loader.data.value.models)
        assertNotNull(loader.data.value.storage)
        assertNotNull(loader.data.value.usage)
    }

    // --------------------------------------------------------------- rows --

    @Test
    fun `the five rows show their live lines in place of the descriptions`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    SettingsHubContent(
                        entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = true)),
                        onOpenCategory = {},
                        onBack = {},
                        summaries = SettingsHubSummaries(
                            voice = "Backend: Gemini Live",
                            machines = "3 machines online",
                            models = "5 models shown · 2 gateways",
                            storage = "85.2 KB on disk",
                            usage = "4.6M tokens · 7 days",
                        ),
                    )
                }
            }
        }
        val lines = listOf(
            Routes.SETTINGS_VOICE to "Backend: Gemini Live",
            Routes.SETTINGS_MACHINES to "3 machines online",
            Routes.SETTINGS_MODELS to "5 models shown · 2 gateways",
            Routes.SETTINGS_STORAGE to "85.2 KB on disk",
            Routes.SETTINGS_USAGE to "4.6M tokens · 7 days",
        )
        for ((route, line) in lines) {
            compose.onNodeWithText(line, substring = true).performScrollTo().assertIsDisplayed()
            assertNotNull(SettingsHubCatalog.entries.first { it.route == route }.summary)
        }
    }

    @Test
    fun `with no live values the rows keep their static descriptions`() {
        compose.setContent {
            HapiTheme(darkTheme = false, dynamicColor = false, oled = false) {
                Surface {
                    SettingsHubContent(
                        entries = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = true)),
                        onOpenCategory = {},
                        onBack = {},
                        summaries = SettingsHubSummaries(),
                    )
                }
            }
        }
        compose.onNodeWithText("Voice assistant, dictation, voices, and keys", substring = true)
            .performScrollTo().assertIsDisplayed()
        compose.onNodeWithText("Hub database size on disk", substring = true)
            .performScrollTo().assertIsDisplayed()
    }
}
