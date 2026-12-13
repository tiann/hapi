@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.settings

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.SqliteStorageUsageResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

class StorageViewModelTest {

    private fun usage(total: Long): SqliteStorageUsageResponse = SqliteStorageUsageResponse(
        path = "/data/hub.sqlite",
        databaseBytes = total,
        walBytes = 0,
        shmBytes = 0,
        totalBytes = total,
    )

    private class FakeGateway : StorageGateway {
        var result: SqliteStorageUsageResponse = SqliteStorageUsageResponse(
            path = "/data/hub.sqlite",
            databaseBytes = 100,
            walBytes = 10,
            shmBytes = 5,
            totalBytes = 115,
        )
        var failure: Exception? = null
        var calls = 0

        override suspend fun sqliteUsage(): SqliteStorageUsageResponse {
            calls += 1
            failure?.let { throw it }
            return result
        }
    }

    private fun TestScope.buildViewModel(gateway: StorageGateway): Pair<StorageViewModel, CoroutineScope> {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        return StorageViewModel(gateway = gateway, scope = scope) to scope
    }

    @Test
    fun `initial load failure shows the error state`() = runTest {
        val gateway = FakeGateway().apply { failure = RuntimeException("hub down") }
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()

        val error = assertIs<StorageUiState.Error>(vm.state.value)
        assertEquals("hub down", error.message)
        assertTrue(!error.isForbidden)

        scope.cancel()
    }

    @Test
    fun `initial 403 maps to the forbidden error`() = runTest {
        val gateway = FakeGateway().apply { failure = ApiError(status = 403) }
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()

        val error = assertIs<StorageUiState.Error>(vm.state.value)
        assertTrue(error.isForbidden)

        scope.cancel()
    }

    @Test
    fun `a failed refresh keeps the snapshot and surfaces the reason`() = runTest {
        val gateway = FakeGateway()
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()
        val first = assertIs<StorageUiState.Data>(vm.state.value)
        assertEquals(115L, first.usage.totalBytes)
        assertNull(first.refreshError)

        gateway.failure = RuntimeException("weak network")
        vm.refresh()
        advanceUntilIdle()

        val kept = assertIs<StorageUiState.Data>(vm.state.value)
        // Web parity: the old picture and the error row coexist.
        assertEquals(first.usage, kept.usage)
        assertEquals("weak network", kept.refreshError)
        assertTrue(!kept.isRefreshing)

        // Recovery clears the refresh error.
        gateway.failure = null
        gateway.result = usage(200)
        vm.refresh()
        advanceUntilIdle()
        val recovered = assertIs<StorageUiState.Data>(vm.state.value)
        assertEquals(200L, recovered.usage.totalBytes)
        assertNull(recovered.refreshError)

        scope.cancel()
    }

    @Test
    fun `a 403 refresh drops the cross-permission snapshot`() = runTest {
        val gateway = FakeGateway()
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()
        assertIs<StorageUiState.Data>(vm.state.value)

        // The identity lost owner mid-session: the old (owner-only) picture
        // must not linger across the permission boundary.
        gateway.failure = ApiError(status = 403)
        vm.refresh()
        advanceUntilIdle()

        val error = assertIs<StorageUiState.Error>(vm.state.value)
        assertTrue(error.isForbidden)

        scope.cancel()
    }

    @Test
    fun `refresh while refreshing is ignored`() = runTest {
        val gateway = FakeGateway()
        val (vm, scope) = buildViewModel(gateway)

        vm.start()
        advanceUntilIdle()
        vm.refresh() // in-flight: not advanced yet
        vm.refresh() // ignored — one load at a time
        advanceUntilIdle()

        assertEquals(2, gateway.calls)

        scope.cancel()
    }
}
