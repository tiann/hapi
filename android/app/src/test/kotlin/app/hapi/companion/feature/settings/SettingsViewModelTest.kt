@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.settings

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import app.hapi.companion.ui.theme.ColorThemePreset
import app.hapi.protocol.wire.HubHealthResponse
import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.HubSettingsResponse
import java.io.File
import java.util.Base64
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/** Builds an unsigned JWT with hub-shaped claims — `JwtPeek` never verifies. */
private fun fakeJwt(ns: String? = "default", uid: Long = 1): String {
    fun b64(text: String): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(text.toByteArray(Charsets.UTF_8))
    val nsPart = ns?.let { ""","ns":"$it"""" } ?: ""
    return "${b64("""{"alg":"HS256","typ":"JWT"}""")}.${b64("""{"uid":$uid$nsPart}""")}.sig"
}

/** Owner gating (`ns === 'default'`) and the About hub probe. */
class SettingsViewModelTest {

    @get:Rule
    val tmp = TemporaryFolder()

    // ------------------------------------------------------------- gating --

    @Test
    fun `only the default namespace is the owner`() {
        assertTrue(isOwnerNamespace(fakeJwt(ns = "default")))
        assertFalse(isOwnerNamespace(fakeJwt(ns = "family")))
        assertFalse(isOwnerNamespace(fakeJwt(ns = "Default"))) // case-sensitive, like the hub
    }

    @Test
    fun `gate fails closed on missing or undecodable tokens`() {
        assertFalse(isOwnerNamespace(null))
        assertFalse(isOwnerNamespace(""))
        assertFalse(isOwnerNamespace("not-a-jwt"))
        assertFalse(isOwnerNamespace(fakeJwt(ns = null))) // claim absent
    }

    // ---------------------------------------------------------- viewmodel --

    /**
     * VM + DataStore scope on the test scheduler as FOREGROUND work —
     * `advanceUntilIdle` drives it; `backgroundScope`-hosted work would never
     * run under pure virtual time (same pattern as `NewSessionViewModelTest`).
     */
    private fun runWithViewModel(
        jwt: String?,
        health: suspend () -> HubHealthResponse,
        fetchCursorRetry: (suspend () -> Boolean?)? = null,
        updateCursorRetry: (suspend (Boolean) -> Boolean?)? = null,
        fetchSessionSummaries: (suspend () -> HubSettingsResponse?)? = null,
        setSummaryContract: (suspend (Boolean) -> HubSettingsResponse?)? = null,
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
                currentJwt = { jwt },
                fetchHealth = health,
                fetchCursorRetry = fetchCursorRetry,
                updateCursorRetry = updateCursorRetry,
                fetchSessionSummaries = fetchSessionSummaries,
                setSummaryContract = setSummaryContract,
                scope = scope,
            )
            advanceUntilIdle()
            assertions(viewModel)
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test fun ownerRetryShowsOnlyConfirmedHubValuesAndReconcilesOnFailure() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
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
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchCursorRetry = { null }, updateCursorRetry = { error("unsupported write") },
    ) { vm ->
        vm.setCursorRetry(true)
        advanceUntilIdle()
        assertEquals(CursorRetrySetting(), vm.cursorRetry.value)
    }

    @Test fun guestCannotFetchOrEnableCursorRetry() = runWithViewModel(
        jwt = fakeJwt(ns = "guest"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchCursorRetry = { error("unexpected read") }, updateCursorRetry = { error("unexpected write") },
    ) { vm ->
        vm.setCursorRetry(true)
        vm.refreshCursorRetry()
        advanceUntilIdle()
        assertEquals(CursorRetrySetting(), vm.cursorRetry.value)
    }

    @Test
    fun `owner flag and hub health resolve from the injected seams`() = runWithViewModel(
        jwt = fakeJwt(ns = "default"),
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
        jwt = fakeJwt(ns = "guest"),
        health = { throw RuntimeException("connection refused") },
    ) { viewModel ->
        assertFalse(viewModel.isOwner.value)
        val info = viewModel.hubInfo.value
        assertTrue(info is HubInfoState.Failed)
        assertEquals("connection refused", info.message)
    }

    @Test
    fun `theme and language setters persist through the prefs`() = runWithViewModel(
        jwt = null,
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

    @Test
    fun `color theme preset setter persists through the prefs`() = runWithViewModel(
        jwt = null,
        health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
    ) { viewModel ->
        viewModel.setPreset(ColorThemePreset.NORD)
        advanceUntilIdle()

        assertEquals(
            ColorThemePreset.NORD,
            viewModel.themeSettings.value.preset,
        )
    }

    // ------------------------------------------------- session summaries --

    @Test fun ownerLoadsBothSummarySwitchesOnceTheGateResolves() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchSessionSummaries = { HubSettingsResponse(sessionSummaryContract = true, sessionSummaryInChat = false) },
    ) { vm ->
        assertEquals(SessionSummaryState(contract = true, inChat = false), vm.sessionSummaries.value)
        assertTrue(vm.sessionSummaries.value.known)
    }

    @Test fun olderHubWithoutTheSummarySwitchesKeepsTheSectionHidden() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchSessionSummaries = { HubSettingsResponse() },
        setSummaryContract = { error("unsupported write") },
    ) { vm ->
        // Web renders nothing while its query has no data; Android hides the section.
        assertFalse(vm.sessionSummaries.value.known)
        vm.setSessionSummary(SessionSummaryField.CONTRACT, true)
        advanceUntilIdle()
        assertEquals(SessionSummaryState(), vm.sessionSummaries.value)
    }

    @Test fun failedReadKeepsTheSectionHiddenAndRetryRecovers() {
        // The first read (the owner gate resolving in init) fails; the next one succeeds.
        var reads = 0
        runWithViewModel(
            jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
            fetchSessionSummaries = {
                reads++
                if (reads == 1) throw IllegalStateException("network down")
                HubSettingsResponse(sessionSummaryContract = true, sessionSummaryInChat = false)
            },
        ) { vm ->
            // Failed read: the switches stay hidden (no guessed values) and the
            // section shows a Retry row with the reason, like the Cursor switch.
            assertEquals(1, reads)
            assertFalse(vm.sessionSummaries.value.known)
            assertEquals(null, vm.sessionSummaries.value.contract)
            assertEquals("network down", vm.sessionSummaries.value.error)
            assertEquals(SessionSummaryState(error = "network down"), vm.sessionSummaries.value)

            // Retry (the Retry row's onClick) re-reads and recovers.
            vm.refreshSessionSummaries()
            advanceUntilIdle()
            assertEquals(2, reads)
            assertEquals(SessionSummaryState(contract = true, inChat = false), vm.sessionSummaries.value)
            assertTrue(vm.sessionSummaries.value.known)
            assertEquals(null, vm.sessionSummaries.value.error)
        }
    }

    @Test fun readFailureHidesTheSwitchesInsteadOfGuessing() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchSessionSummaries = { throw IllegalStateException("network down") },
    ) { vm ->
        // The switches stay hidden (no guessed values); the section shows
        // a Retry row with the reason, like the Cursor switch on main.
        assertFalse(vm.sessionSummaries.value.known)
        assertEquals("network down", vm.sessionSummaries.value.error)
        assertEquals(SessionSummaryState(error = "network down"), vm.sessionSummaries.value)
    }

    @Test fun guestNeverFetchesOrWritesTheSummarySwitches() {
        var puts = 0
        var reads = 0
        runWithViewModel(
            jwt = fakeJwt(ns = "guest"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
            fetchSessionSummaries = { reads++; HubSettingsResponse(sessionSummaryContract = false, sessionSummaryInChat = false) },
            setSummaryContract = { enabled -> puts++; HubSettingsResponse(sessionSummaryContract = enabled, sessionSummaryInChat = false) },
        ) { vm ->
            vm.setSessionSummary(SessionSummaryField.CONTRACT, true)
            vm.refreshSessionSummaries()
            advanceUntilIdle()
            // The owner gate blocks both the read and the write: nothing was
            // requested and nothing is in flight.
            assertEquals(SessionSummaryState(), vm.sessionSummaries.value)
            assertFalse(vm.sessionSummaries.value.pending)
            assertEquals(0, puts)
            assertEquals(0, reads)
        }
    }

    @Test fun successfulWriteReplacesTheConfirmedValues() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchSessionSummaries = { HubSettingsResponse(sessionSummaryContract = false, sessionSummaryInChat = false) },
        setSummaryContract = { enabled -> HubSettingsResponse(sessionSummaryContract = enabled, sessionSummaryInChat = false) },
    ) { vm ->
        vm.setSessionSummary(SessionSummaryField.CONTRACT, true)
        advanceUntilIdle()
        assertEquals(SessionSummaryState(contract = true, inChat = false), vm.sessionSummaries.value)
    }

    @Test fun failedWriteKeepsTheConfirmedValuesAndShowsOnlyReconciledState() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchSessionSummaries = { HubSettingsResponse(sessionSummaryContract = false, sessionSummaryInChat = false) },
        setSummaryContract = { throw IllegalStateException("hub busy") },
    ) { vm ->
        vm.setSessionSummary(SessionSummaryField.CONTRACT, true)
        assertEquals(true, vm.sessionSummaries.value.pending)
        advanceUntilIdle()
        // The switch never flips on a failed save; the re-read hub values
        // stay, and the error says why.
        assertEquals(false, vm.sessionSummaries.value.contract)
        assertEquals(false, vm.sessionSummaries.value.inChat)
        assertEquals("hub busy", vm.sessionSummaries.value.error)
        assertFalse(vm.sessionSummaries.value.pending)
    }

    @Test fun aSecondToggleWhileAWriteIsInFlightIsDropped() = runTest {
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) {
                File(tmp.root, "summary-inflight-${System.nanoTime()}.preferences_pb")
            }
            val gate = CompletableDeferred<Unit>()
            var puts = 0
            val vm = SettingsViewModel(
                themePrefs = ThemePrefs(dataStore),
                languagePrefs = LanguagePrefs(dataStore),
                hubUrl = "https://hub.example",
                currentJwt = { fakeJwt(ns = "default") },
                fetchHealth = { HubHealthResponse(status = "ok", protocolVersion = 1) },
                fetchSessionSummaries = { HubSettingsResponse(sessionSummaryContract = false, sessionSummaryInChat = false) },
                setSummaryContract = { enabled ->
                    puts++
                    gate.await()
                    HubSettingsResponse(sessionSummaryContract = enabled, sessionSummaryInChat = false)
                },
                scope = scope,
            )
            advanceUntilIdle()

            // The first PUT is held open, so the second toggle arrives while
            // the save is genuinely pending — web's `if (isPending) return`.
            vm.setSessionSummary(SessionSummaryField.CONTRACT, true)
            advanceUntilIdle()
            assertEquals(true, vm.sessionSummaries.value.pending)
            vm.setSessionSummary(SessionSummaryField.CONTRACT, false)
            advanceUntilIdle()
            assertEquals(1, puts)
            // The held save then lands with ITS value; the dropped toggle left no trace.
            gate.complete(Unit)
            advanceUntilIdle()
            assertEquals(SessionSummaryState(contract = true, inChat = false), vm.sessionSummaries.value)
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test fun aRefusedWriteClearsTheSectionLikeTheCursorSwitch() = runWithViewModel(
        jwt = fakeJwt(ns = "default"), health = { HubHealthResponse(status = "ok", protocolVersion = 1) },
        fetchSessionSummaries = { HubSettingsResponse(sessionSummaryContract = true, sessionSummaryInChat = false) },
        setSummaryContract = { throw ApiError.from(403, """{"error":"Hub settings are only available to the hub owner"}""") },
    ) { vm ->
        vm.setSessionSummary(SessionSummaryField.CONTRACT, false)
        advanceUntilIdle()
        assertEquals(SessionSummaryState(), vm.sessionSummaries.value)
    }
}
