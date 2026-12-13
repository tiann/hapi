package app.hapi.companion.feature.settings

import app.hapi.companion.Routes
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

/**
 * The settings hub's category list is data: gating and ordering live here, so
 * later slices (Display/Chat/Voice/Machines) extend the catalog and these
 * tests keep the owner contract honest.
 */
class SettingsHubCatalogTest {

    @Test
    fun `owners see the categories in the web order with machines after voice and storage before usage`() {
        val routes = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = true))
            .map { it.route }

        // web/src/routes/settings/categories.ts: general, display, chat,
        // shortcuts, voice, machines, models, storage, usage, about — with
        // the app's own passkeys page after general.
        assertEquals(
            listOf(
                Routes.SETTINGS_GENERAL,
                Routes.SETTINGS_PASSKEYS,
                Routes.SETTINGS_DISPLAY,
                Routes.SETTINGS_CHAT,
                Routes.SETTINGS_SHORTCUTS,
                Routes.SETTINGS_VOICE,
                Routes.SETTINGS_MACHINES,
                Routes.SETTINGS_MODELS,
                Routes.SETTINGS_STORAGE,
                Routes.SETTINGS_USAGE,
                Routes.SETTINGS_ABOUT,
            ),
            routes,
        )
    }

    @Test
    fun `non-owners see the ungated categories including machines`() {
        val routes = SettingsHubCatalog.visibleEntries(SettingsHubState(isOwner = false))
            .map { it.route }

        assertEquals(
            listOf(
                Routes.SETTINGS_GENERAL,
                Routes.SETTINGS_PASSKEYS,
                Routes.SETTINGS_DISPLAY,
                Routes.SETTINGS_CHAT,
                Routes.SETTINGS_SHORTCUTS,
                Routes.SETTINGS_VOICE,
                Routes.SETTINGS_MACHINES,
                Routes.SETTINGS_ABOUT,
            ),
            routes,
        )
    }

    @Test
    fun `machines is a category of its own, not a child of general`() {
        val machines = SettingsHubCatalog.entries.first { it.route == Routes.SETTINGS_MACHINES }

        assertTrue(machines.isVisible(SettingsHubState(isOwner = false)))
        assertEquals(Routes.SETTINGS_MACHINES, settingsCategoryRoute(Routes.SETTINGS_MACHINES))
    }

    @Test
    fun `the web summaries replace the static descriptions where a category has one`() {
        val summaries = SettingsHubSummaries(
            language = "简体中文",
            appearance = "Dark",
            fontScalePercent = 130,
            enterBehavior = "Send message",
            versionName = "1.2.3",
            voice = "Backend: Gemini Live",
            machines = "3 machines online",
            models = "5 models shown · 2 gateways",
            storage = "85.2 KB on disk",
            usage = "4.6M tokens · 7 days",
        )
        val summaryOf = { route: String ->
            SettingsHubCatalog.entries.first { it.route == route }.summary?.invoke(summaries)
        }

        assertEquals("简体中文", summaryOf(Routes.SETTINGS_GENERAL))
        assertEquals("Dark · 130%", summaryOf(Routes.SETTINGS_DISPLAY))
        assertEquals("Send message", summaryOf(Routes.SETTINGS_CHAT))
        assertEquals("v1.2.3", summaryOf(Routes.SETTINGS_ABOUT))
        assertEquals("Backend: Gemini Live", summaryOf(Routes.SETTINGS_VOICE))
        assertEquals("3 machines online", summaryOf(Routes.SETTINGS_MACHINES))
        assertEquals("5 models shown · 2 gateways", summaryOf(Routes.SETTINGS_MODELS))
        assertEquals("85.2 KB on disk", summaryOf(Routes.SETTINGS_STORAGE))
        assertEquals("4.6M tokens · 7 days", summaryOf(Routes.SETTINGS_USAGE))
        // Categories without a live value keep their static description.
        assertEquals(null, summaryOf(Routes.SETTINGS_PASSKEYS))
        assertEquals(null, summaryOf(Routes.SETTINGS_SHORTCUTS))
        assertEquals(null, SettingsHubSummaries().display)
        assertEquals(null, SettingsHubSummaries(appearance = "Light").display)
        // No data at all: every live row falls through to its description.
        val empty = SettingsHubSummaries()
        for (route in listOf(
            Routes.SETTINGS_VOICE,
            Routes.SETTINGS_MACHINES,
            Routes.SETTINGS_MODELS,
            Routes.SETTINGS_STORAGE,
            Routes.SETTINGS_USAGE,
        )) {
            assertEquals(null, SettingsHubCatalog.entries.first { it.route == route }.summary?.invoke(empty))
        }
    }

    @Test
    fun `general stays visible regardless of ownership`() {
        val general = SettingsHubCatalog.entries.first { it.route == Routes.SETTINGS_GENERAL }

        assertTrue(general.isVisible(SettingsHubState(isOwner = true)))
        assertTrue(general.isVisible(SettingsHubState(isOwner = false)))
    }

    @Test
    fun `catalog routes are unique so hub rows never shadow each other`() {
        val routes = SettingsHubCatalog.entries.map { it.route }

        assertEquals(routes.size, routes.toSet().size)
    }

    @Test
    fun `wide layout starts at 1024 dp and nested pages select the owning category`() {
        assertFalse(isWideSettings(1023))
        assertTrue(isWideSettings(1024))
        assertEquals(Routes.SETTINGS_DISPLAY, settingsCategoryRoute(Routes.SETTINGS))
        assertEquals(Routes.SETTINGS_ABOUT, settingsCategoryRoute(Routes.SETTINGS_ABOUT))
        assertEquals(Routes.SETTINGS_VOICE, settingsCategoryRoute(Routes.SETTINGS_VOICE_ADVANCED))
        assertEquals(Routes.SETTINGS_MACHINES, settingsCategoryRoute(Routes.SETTINGS_MACHINES))
        assertEquals(null, settingsCategoryRoute(Routes.HOME))
    }

    @Test
    fun `every hub row carries a summary`() {
        SettingsHubCatalog.entries.forEach { entry ->
            assertNotNull(entry.descriptionRes, "${entry.route} needs a hub summary")
        }
    }
}
