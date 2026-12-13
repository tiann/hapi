@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.GithubPrAwarenessFeature
import app.hapi.protocol.wire.UpdateFeaturesRequest
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import java.io.File
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/** Builds an unsigned JWT with hub-shaped claims — `JwtPeek` never verifies. */
private fun fakeAuthValue(ns: String? = "default", uid: Long = 1): String {
    fun b64(text: String): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(text.toByteArray(Charsets.UTF_8))
    val nsPart = ns?.let { ""","ns":"$it"""" } ?: ""
    return "${b64("""{"alg":"HS256","typ":"JWT"}""")}.${b64("""{"uid":$uid$nsPart}""")}.sig"
}

/** Owner gating (`ns === 'default'`) and the About hub probe. */
class SettingsViewModelTest {

    @get:Rule
    val tmp = TemporaryFolder()

    /** What the fake hub was asked to change; a test fills [gate] to hold a change mid-flight. */
    private val asked = mutableListOf<UpdateFeaturesRequest>()
    private val gate = CompletableDeferred<Unit>()

    // ------------------------------------------------------------- gating --

    @Test
    fun `only the default namespace is the owner`() {
        assertTrue(isOwnerNamespace(fakeAuthValue(ns = "default")))
        assertFalse(isOwnerNamespace(fakeAuthValue(ns = "family")))
        assertFalse(isOwnerNamespace(fakeAuthValue(ns = "Default"))) // case-sensitive, like the hub
    }

    @Test
    fun `gate fails closed on missing or undecodable tokens`() {
        assertFalse(isOwnerNamespace(null))
        assertFalse(isOwnerNamespace(""))
        assertFalse(isOwnerNamespace("not-a-jwt"))
        assertFalse(isOwnerNamespace(fakeAuthValue(ns = null))) // claim absent
    }

    // ---------------------------------------------------------- viewmodel --

    /**
     * VM + DataStore scope on the test scheduler as FOREGROUND work —
     * `advanceUntilIdle` drives it; `backgroundScope`-hosted work would never
     * run under pure virtual time (same pattern as `NewSessionViewModelTest`).
     */
    private fun runWithViewModel(
        authValue: String?,
        health: suspend () -> HubHealthResponse,
        hubSettings: suspend () -> HubSettings = {
            HubSettings(sessionSummaryContract = false, sessionSummaryInChat = false)
        },
        putHubSettings: suspend (UpdateHubSettingsRequest) -> HubSettings = { patch ->
            // Default fake echoes the patch over an all-off base.
            HubSettings(
                sessionSummaryContract = patch.sessionSummaryContract ?: false,
                sessionSummaryInChat = patch.sessionSummaryInChat ?: false,
                autoTitlePerTurn = patch.autoTitlePerTurn,
                disablePeerTools = patch.disablePeerTools,
            )
        },
        fetchCursorRetry: (suspend () -> Boolean?)? = null,
        updateCursorRetry: (suspend (Boolean) -> Boolean?)? = null,
        fetchFeatures: (suspend () -> FeaturesResponse)? = null,
        patchFeatures: (suspend (UpdateFeaturesRequest) -> FeaturesResponse)? = null,
        assertions: suspend TestScope.(SettingsViewModel) -> Unit,
    ) = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) {
                File(tmp.root, "settings-vm-${System.nanoTime()}.preferences_pb")
            }
            val viewModel = SettingsViewModel(
                themePrefs = ThemePrefs(dataStore),
                languagePrefs = LanguagePrefs(dataStore),
                hubUrl = "https://hub.example",
                authValueProvider = { authValue },
                fetchHealth = health,
                fetchHubSettings = hubSettings,
                putHubSettings = putHubSettings,
                fetchCursorRetry = fetchCursorRetry,
                updateCursorRetry = updateCursorRetry,
                fetchFeatures = fetchFeatures,
                patchFeatures = patchFeatures,
                scope = scope,
            )
            advanceUntilIdle()
            assertions(viewModel)
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test fun ownerRetryShowsOnlyConfirmedHubValuesAndReconcilesOnFailure() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchCursorRetry = { false }, updateCursorRetry = { throw IllegalStateException("runner unavailable") },
    ) { vm ->
        assertEquals(false, vm.cursorRetry.value.enabled)
        vm.setCursorRetry(true)
        assertEquals(false, vm.cursorRetry.value.enabled)
        advanceUntilIdle()
        assertEquals(false, vm.cursorRetry.value.enabled)
        assertEquals("runner unavailable", vm.cursorRetry.value.error)
    }

    @Test fun olderHubDoesNotOfferOrWriteAnAbsentField() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchCursorRetry = { null }, updateCursorRetry = { error("unsupported write") },
    ) { vm ->
        vm.setCursorRetry(true)
        advanceUntilIdle()
        assertEquals(CursorRetrySetting(), vm.cursorRetry.value)
    }

    @Test fun guestCannotFetchOrEnableCursorRetry() = runWithViewModel(
        authValue = fakeAuthValue(ns = "guest"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchCursorRetry = { error("unexpected read") }, updateCursorRetry = { error("unexpected write") },
    ) { vm ->
        vm.setCursorRetry(true)
        vm.refreshCursorRetry()
        advanceUntilIdle()
        assertEquals(CursorRetrySetting(), vm.cursorRetry.value)
    }

    @Test
    fun `owner flag and hub health resolve from the injected seams`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
    ) { viewModel ->
        assertTrue(viewModel.isOwner.value)
        val info = viewModel.hubInfo.value
        assertTrue(info is HubInfoState.Loaded)
        assertEquals("ok", info.health.status)
        assertEquals(1, info.health.protocolVersion)
    }

    @Test
    fun `non-owner namespace hides the dashboards and health failures surface`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "guest"),
        health = { throw RuntimeException("connection refused") },
    ) { viewModel ->
        assertFalse(viewModel.isOwner.value)
        val info = viewModel.hubInfo.value
        assertTrue(info is HubInfoState.Failed)
        assertEquals("connection refused", info.message)
    }

    @Test
    fun `theme and language setters persist through the prefs`() = runWithViewModel(
        authValue = null,
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
    ) { viewModel ->
        viewModel.setThemeMode(ThemeMode.OLED)
        viewModel.setDynamicColor(false)
        viewModel.setLanguage(AppLanguage.SIMPLIFIED_CHINESE)
        advanceUntilIdle()

        assertEquals(ThemeMode.OLED, viewModel.themeSettings.value.mode)
        assertFalse(viewModel.themeSettings.value.dynamicColor)
        assertEquals(AppLanguage.SIMPLIFIED_CHINESE, viewModel.language.value)
    }

    // --------------------------------------------------------- hub settings --

    @Test
    fun `owner loads hub settings once the gate resolves`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        hubSettings = {
            HubSettings(
                sessionSummaryContract = true,
                sessionSummaryInChat = false,
                autoTitlePerTurn = true,
                disablePeerTools = true,
            )
        },
    ) { viewModel ->
        val state = viewModel.hubSettings.value
        assertTrue(state is HubSettingsState.Loaded)
        assertTrue(state.settings.sessionSummaryContract)
        assertEquals(true, state.settings.autoTitlePerTurn)
        assertEquals(true, state.settings.disablePeerTools)
        assertNull(viewModel.hubSettingsSaveError.value)
    }

    @Test
    fun `upstream hub without the fork extensions keeps them null`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        hubSettings = { HubSettings(sessionSummaryContract = false, sessionSummaryInChat = true) },
    ) { viewModel ->
        val state = viewModel.hubSettings.value
        assertTrue(state is HubSettingsState.Loaded)
        assertTrue(state.settings.sessionSummaryInChat)
        assertNull(state.settings.autoTitlePerTurn)
        assertNull(state.settings.disablePeerTools)
    }

    @Test
    fun `non-owner never fetches hub settings`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "guest"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        hubSettings = { error("GET /api/hub-settings must not be called for non-owners") },
    ) { viewModel ->
        assertFalse(viewModel.isOwner.value)
        // Sections render only on Loaded; null = hidden, like web with no data.
        assertNull(viewModel.hubSettings.value)
    }

    @Test
    fun `load failure surfaces as Failed and hides the sections`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        hubSettings = { throw RuntimeException("403 forbidden") },
    ) { viewModel ->
        val state = viewModel.hubSettings.value
        assertTrue(state is HubSettingsState.Failed)
        assertEquals("403 forbidden", state.message)
    }

    @Test
    fun `update success replaces the loaded state and clears the error`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        putHubSettings = { patch ->
            HubSettings(
                sessionSummaryContract = patch.sessionSummaryContract ?: false,
                sessionSummaryInChat = true,
                autoTitlePerTurn = null,
                disablePeerTools = null,
            )
        },
    ) { viewModel ->
        viewModel.updateHubSettings(UpdateHubSettingsRequest(sessionSummaryContract = true))
        advanceUntilIdle()

        val state = viewModel.hubSettings.value
        assertTrue(state is HubSettingsState.Loaded)
        assertTrue(state.settings.sessionSummaryContract)
        assertTrue(state.settings.sessionSummaryInChat)
        assertNull(viewModel.hubSettingsSaveError.value)
    }

    @Test
    fun `update failure keeps the loaded values and surfaces the message`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"),
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        putHubSettings = { throw RuntimeException("network down") },
    ) { viewModel ->
        viewModel.updateHubSettings(UpdateHubSettingsRequest(disablePeerTools = true))
        advanceUntilIdle()

        assertEquals("network down", viewModel.hubSettingsSaveError.value)
        // Last loaded state survives — the switches don't flip on a failed save.
        val state = viewModel.hubSettings.value
        assertTrue(state is HubSettingsState.Loaded)
        assertFalse(state.settings.sessionSummaryContract)
    }

    @Test
    fun `a second toggle while a save is in flight is dropped`() {
        var puts = 0
        runTest {
            val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
            try {
                val dataStore = PreferenceDataStoreFactory.create(scope = scope) {
                    File(tmp.root, "inflight-${System.nanoTime()}.preferences_pb")
                }
                val viewModel = SettingsViewModel(
                    themePrefs = ThemePrefs(dataStore),
                    languagePrefs = LanguagePrefs(dataStore),
                    hubUrl = "https://hub.example",
                    authValueProvider = { fakeAuthValue(ns = "default") },
                    fetchHealth = { HubHealthResponse(status = "ok", protocolVersion = 1) },
                    fetchHubSettings = { HubSettings(false, false) },
                    putHubSettings = { patch ->
                        puts++
                        HubSettings(
                            sessionSummaryContract = patch.sessionSummaryContract ?: false,
                            sessionSummaryInChat = false,
                        )
                    },
                    scope = scope,
                )
                advanceUntilIdle()

                // Both queued before the first PUT runs → the second is a no-op
                // (web twin: `if (isPending) return`).
                viewModel.updateHubSettings(UpdateHubSettingsRequest(sessionSummaryContract = true))
                viewModel.updateHubSettings(UpdateHubSettingsRequest(sessionSummaryInChat = true))
                advanceUntilIdle()

                assertEquals(1, puts)
                assertTrue(
                    (viewModel.hubSettings.value as HubSettingsState.Loaded)
                        .settings.sessionSummaryContract,
                )
                assertFalse(
                    (viewModel.hubSettings.value as HubSettingsState.Loaded)
                        .settings.sessionSummaryInChat,
                )
            } finally {
                scope.coroutineContext[Job]?.cancelAndJoin()
            }
        }
    }

    @Test
    fun `color theme preset setter persists through the prefs`() = runWithViewModel(
        authValue = null,
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
    ) { viewModel ->
        viewModel.setPreset(ColorThemePreset.NORD)
        advanceUntilIdle()

        assertEquals(
            ColorThemePreset.NORD,
            viewModel.themeSettings.value.preset,
        )
    }

    // ------------------------------------------------- the hub's features (batch 53) --

    private fun awareness(on: Boolean, source: String = "default") = FeaturesResponse(githubPrAwareness = GithubPrAwarenessFeature(on, source))

    @Test
    fun `the owner loads the hub's features and a change to the PR awareness replaces them`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchFeatures = { awareness(false) },
        patchFeatures = { request -> asked += request; awareness(request.githubPrAwareness, source = "file") },
    ) { vm ->
        advanceUntilIdle()
        assertEquals(HubFeaturesState.Loaded(awareness(false)), vm.hubFeatures.value)

        vm.setGithubPrAwareness(true)
        advanceUntilIdle()

        assertEquals(listOf(UpdateFeaturesRequest(true)), asked)
        assertEquals(HubFeaturesState.Loaded(awareness(true, source = "file")), vm.hubFeatures.value)
        assertFalse(vm.githubPrAwarenessPending.value)
        assertNull(vm.githubPrAwarenessError.value)
    }

    @Test
    fun `a refused change keeps the PR awareness and says why`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchFeatures = { awareness(true) },
        patchFeatures = { throw IllegalStateException("database is locked") },
    ) { vm ->
        advanceUntilIdle()

        vm.setGithubPrAwareness(false)
        advanceUntilIdle()

        assertEquals(HubFeaturesState.Loaded(awareness(true)), vm.hubFeatures.value)
        assertEquals("database is locked", vm.githubPrAwarenessError.value)
        assertFalse(vm.githubPrAwarenessPending.value)
    }

    @Test
    fun `a second tap on the PR awareness while a change is out is dropped`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchFeatures = { awareness(false) },
        patchFeatures = { request -> asked += request; gate.await(); awareness(request.githubPrAwareness) },
    ) { vm ->
        advanceUntilIdle()

        vm.setGithubPrAwareness(true)
        vm.setGithubPrAwareness(false)
        advanceUntilIdle()

        assertEquals(listOf(UpdateFeaturesRequest(true)), asked)
        assertTrue(vm.githubPrAwarenessPending.value)
        gate.complete(Unit)
        advanceUntilIdle()
        assertFalse(vm.githubPrAwarenessPending.value)
    }

    @Test
    fun `features that cannot be read are Failed, and the switch waits`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchFeatures = { throw IllegalStateException("boom") },
        patchFeatures = { request -> awareness(request.githubPrAwareness) },
    ) { vm ->
        advanceUntilIdle()

        assertEquals(HubFeaturesState.Failed("boom"), vm.hubFeatures.value)
    }

    @Test
    fun `non-owner never asks for the features`() = runWithViewModel(
        authValue = fakeAuthValue(ns = "other"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchFeatures = { asked += UpdateFeaturesRequest(false); awareness(true) },
        patchFeatures = { request -> asked += request; awareness(request.githubPrAwareness) },
    ) { vm ->
        advanceUntilIdle()

        assertNull(vm.hubFeatures.value)
        vm.setGithubPrAwareness(true)
        advanceUntilIdle()
        assertEquals(emptyList<UpdateFeaturesRequest>(), asked)
    }
}
