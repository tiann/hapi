@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.data.store.UsageQuotaStore
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import app.hapi.protocol.wire.UsageQuotasResponse
import app.hapi.protocol.wire.UsageSummaryBucket
import app.hapi.protocol.wire.UsageSummaryRange
import app.hapi.protocol.wire.UsageSummaryResponse
import app.hapi.protocol.wire.UsageSummaryTotals
import java.time.LocalDate
import java.time.ZoneId
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/** Range/reload/error-state behavior of the two dashboard ViewModels. */
class UsageViewModelTest {

    private val zone = ZoneId.of("Asia/Shanghai")

    /**
     * VM scope on the test scheduler as FOREGROUND work — `advanceUntilIdle`
     * drives it; a `backgroundScope`-hosted VM would never run under pure
     * virtual time (same pattern as `NewSessionViewModelTest`).
     */
    private fun TestScope.newVmScope(): CoroutineScope =
        CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))

    private fun TestScope.quotaStore(
        loadQuotas: suspend (Boolean) -> UsageQuotasResponse = { UsageQuotasResponse(emptyList()) },
        loadSettings: suspend () -> HubSettings = { HubSettings(false, false, agentQuotaAutoRefresh = true) },
        updateSettings: suspend (UpdateHubSettingsRequest) -> HubSettings = { error("unexpected PUT") },
    ): UsageQuotaStore = UsageQuotaStore(
        scope = newVmScope(),
        loadQuotas = loadQuotas,
        loadHubSettings = loadSettings,
        updateHubSettings = updateSettings,
        nowMs = { testScheduler.currentTime },
    )

    private fun bucket(key: String, total: Long): UsageSummaryBucket = UsageSummaryBucket(
        key = key,
        inputTokens = total,
        outputTokens = 0,
        cacheReadTokens = 0,
        cacheCreationTokens = 0,
        totalTokens = total,
        uncachedTokens = total,
        requests = 1,
    )

    private fun summary(daily: List<UsageSummaryBucket>): UsageSummaryResponse = UsageSummaryResponse(
        range = UsageSummaryRange(from = null, to = 2),
        totals = UsageSummaryTotals(0, 0, 0, 0, 0, 0, 0, 0),
        daily = daily,
        byAgent = emptyList(),
        byModel = emptyList(),
        updatedAt = 2,
    )

    @Test
    fun `loads on start with the device zone and fills the 7d calendar`() = runTest {
        val requested = mutableListOf<Pair<String, String>>()
        val viewModel = UsageViewModel(
            quotaStore = quotaStore(),
            gateway = { range, timeZone ->
                requested += range to timeZone
                summary(listOf(bucket("2026-08-18", 7)))
            },
            scope = newVmScope(),
            zone = zone,
            today = { LocalDate.of(2026, 8, 18) },
        )
        viewModel.start()
        advanceUntilIdle()

        assertEquals(listOf("7d" to "Asia/Shanghai"), requested)
        val state = viewModel.state.value
        assertTrue(state is UsageUiState.Data)
        assertEquals(7, state.dailyBars.size)
        assertEquals("2026-08-12", state.dailyBars.first().key)
        assertEquals(7, state.dailyBars.last().totalTokens)
    }

    @Test
    fun `switching range refetches and range=all keeps sparse bars`() = runTest {
        val requested = mutableListOf<String>()
        val viewModel = UsageViewModel(
            quotaStore = quotaStore(),
            gateway = { range, _ ->
                requested += range
                summary(listOf(bucket("2024-01-01", 3)))
            },
            scope = newVmScope(),
            zone = zone,
            today = { LocalDate.of(2026, 8, 18) },
        )
        viewModel.start()
        advanceUntilIdle()
        viewModel.setRange(UsageRange.ALL)
        // Re-selecting the current range must not refetch.
        viewModel.setRange(UsageRange.ALL)
        advanceUntilIdle()

        assertEquals(listOf("7d", "all"), requested)
        val state = viewModel.state.value
        assertTrue(state is UsageUiState.Data)
        assertEquals(listOf("2024-01-01"), state.dailyBars.map { it.key })
    }

    @Test
    fun `403 maps to the forbidden error state`() = runTest {
        val viewModel = UsageViewModel(
            quotaStore = quotaStore(),
            gateway = { _, _ -> throw ApiError(status = 403, body = """{"error":"owner only"}""") },
            scope = newVmScope(),
            zone = zone,
        )
        viewModel.start()
        advanceUntilIdle()

        val state = viewModel.state.value
        assertTrue(state is UsageUiState.Error)
        assertTrue(state.isForbidden)
    }

    @Test
    fun `plain failures keep retry available and retry recovers`() = runTest {
        var fail = true
        val viewModel = UsageViewModel(
            quotaStore = quotaStore(),
            gateway = { _, _ ->
                if (fail) throw RuntimeException("boom") else summary(emptyList())
            },
            scope = newVmScope(),
            zone = zone,
        )
        viewModel.start()
        advanceUntilIdle()
        val error = viewModel.state.value
        assertTrue(error is UsageUiState.Error)
        assertFalse(error.isForbidden)
        assertEquals("boom", error.message)

        fail = false
        viewModel.retry()
        advanceUntilIdle()
        assertTrue(viewModel.state.value is UsageUiState.Data)
    }

    @Test
    fun `quotas load once across ranges and retain data only for transient refresh failures`() = runTest {
        val calls = mutableListOf<Boolean>()
        var failure: ApiError? = null
        val snapshot = UsageQuotasResponse(emptyList())
        val vm = UsageViewModel(
            gateway = { _, _ -> summary(emptyList()) },
            quotaStore = quotaStore(loadQuotas = { refresh ->
                calls += refresh
                failure?.let { throw it }
                snapshot
            }),
            scope = newVmScope(),
        )
        vm.start()
        advanceUntilIdle()
        vm.setRange(UsageRange.ALL)
        vm.start()
        advanceUntilIdle()
        assertEquals(listOf(false), calls)
        failure = ApiError(503)
        vm.refreshQuotas()
        vm.refreshQuotas()
        advanceUntilIdle()
        assertEquals(listOf(false, true), calls)
        assertEquals(snapshot, vm.quotas.value.snapshot)
        assertEquals(failure, vm.quotas.value.failure)
        failure = ApiError(403)
        vm.refreshQuotas()
        advanceUntilIdle()
        assertEquals(null, vm.quotas.value.snapshot)
        assertEquals(failure, vm.quotas.value.failure)
        assertTrue(vm.state.value is UsageUiState.Data)
    }

    @Test
    fun `page re-entry revalidates independent 30s setting and 60s quota caches`() = runTest {
        val settingsReads = mutableListOf<Long>()
        val quotaReads = mutableListOf<Pair<Long, Boolean>>()
        val store = quotaStore(
            loadQuotas = { refresh ->
                quotaReads += testScheduler.currentTime to refresh
                UsageQuotasResponse(emptyList())
            },
            loadSettings = {
                settingsReads += testScheduler.currentTime
                HubSettings(false, false, agentQuotaAutoRefresh = false)
            },
        )
        fun newPage() = UsageViewModel(
            gateway = { _, _ -> summary(emptyList()) },
            quotaStore = store,
            scope = newVmScope(),
        )

        val first = newPage()
        first.start()
        runCurrent()
        first.stop()
        advanceTimeBy(29_999)
        val second = newPage()
        second.start()
        runCurrent()
        assertEquals(listOf(0L), settingsReads)
        assertEquals(listOf(0L to false), quotaReads)
        assertEquals(false, second.quotaAutoRefresh.value.enabled)

        second.stop()
        advanceTimeBy(1)
        second.start()
        runCurrent()
        assertEquals(listOf(0L, 30_000L), settingsReads)
        assertEquals(listOf(0L to false), quotaReads)

        advanceTimeBy(30_000)
        runCurrent()
        // Merely becoming stale while visible does not start a periodic read.
        assertEquals(listOf(0L, 30_000L), settingsReads)
        assertEquals(listOf(0L to false), quotaReads)
        second.stop()
        second.start()
        runCurrent()
        assertEquals(listOf(0L, 30_000L, 60_000L), settingsReads)
        assertEquals(listOf(0L to false, 60_000L to false), quotaReads)
        second.stop()
    }

    @Test
    fun `stale requests recover after a visible reconnect but not after plain app focus`() = runTest {
        val foreground = MutableStateFlow(true)
        val online = MutableStateFlow(true)
        val offline = ApiError(503)
        var reads = 0
        var fail = true
        val vm = UsageViewModel(
            gateway = { _, _ -> summary(emptyList()) },
            quotaStore = quotaStore(loadQuotas = { refresh ->
                assertFalse(refresh)
                reads++
                if (fail) throw offline
                UsageQuotasResponse(emptyList())
            }),
            scope = newVmScope(),
            foreground = foreground,
            networkAvailable = online,
        )
        vm.start()
        runCurrent()
        assertEquals(offline, vm.quotas.value.failure)
        assertEquals(1, reads)

        foreground.value = false
        runCurrent()
        advanceTimeBy(60_000)
        foreground.value = true
        runCurrent()
        assertEquals(1, reads)

        foreground.value = false
        online.value = false
        runCurrent()
        fail = false
        online.value = true
        runCurrent()
        assertEquals(1, reads)
        foreground.value = true
        runCurrent()
        assertEquals(2, reads)
        assertEquals(null, vm.quotas.value.failure)
        assertEquals(UsageQuotasResponse(emptyList()), vm.quotas.value.snapshot)

        online.value = false
        runCurrent()
        online.value = true
        runCurrent()
        assertEquals(2, reads) // Fresh after recovery.

        vm.stop()
        advanceTimeBy(60_000)
        online.value = false
        runCurrent()
        online.value = true
        runCurrent()
        assertEquals(2, reads) // No visible observer.
    }

    @Test
    fun `a page re-entering during passive cancellation can load again`() = runTest {
        var calls = 0
        var cancelled = false
        val release = CompletableDeferred<Unit>()
        val store = quotaStore(loadQuotas = {
            if (calls++ == 0) {
                try {
                    awaitCancellation()
                } finally {
                    withContext(NonCancellable) { release.await() }
                    cancelled = true
                }
            }
            UsageQuotasResponse(emptyList())
        })
        fun newPage() = UsageViewModel(
            gateway = { _, _ -> summary(emptyList()) },
            quotaStore = store,
            scope = newVmScope(),
        )
        val first = newPage()
        first.start()
        runCurrent()
        assertTrue(first.quotas.value.loading)
        first.stop()
        val second = newPage()
        second.start()
        runCurrent()
        assertFalse(cancelled)
        assertEquals(1, calls)

        release.complete(Unit)
        runCurrent()
        assertTrue(cancelled)
        assertEquals(2, calls)
        assertFalse(second.quotas.value.loading)
        assertEquals(null, second.quotas.value.failure)
        second.stop()
    }

    // ------------------------------------------------------------ storage --

    @Test
    fun `storage refresh keeps data while refreshing and surfaces 403`() = runTest {
        var bytes = 100L
        val viewModel = StorageViewModel(
            gateway = {
                SqliteStorageUsageResponse(
                    path = "/x/hapi.db",
                    databaseBytes = bytes,
                    walBytes = 0,
                    shmBytes = 0,
                    totalBytes = bytes,
                )
            },
            scope = newVmScope(),
        )
        viewModel.start()
        advanceUntilIdle()
        assertEquals(100, (viewModel.state.value as StorageUiState.Data).usage.totalBytes)

        bytes = 250
        viewModel.refresh()
        // Mid-refresh the old snapshot stays on screen, flagged refreshing.
        val midway = viewModel.state.value
        assertTrue(midway is StorageUiState.Data)
        assertTrue(midway.isRefreshing)
        assertEquals(100, midway.usage.totalBytes)
        advanceUntilIdle()
        val refreshed = viewModel.state.value
        assertTrue(refreshed is StorageUiState.Data)
        assertFalse(refreshed.isRefreshing)
        assertEquals(250, refreshed.usage.totalBytes)
    }

    @Test
    fun `storage 403 maps to forbidden`() = runTest {
        val viewModel = StorageViewModel(
            gateway = { throw ApiError(status = 403) },
            scope = newVmScope(),
        )
        viewModel.start()
        advanceUntilIdle()
        val state = viewModel.state.value
        assertTrue(state is StorageUiState.Error)
        assertTrue(state.isForbidden)
    }
}
