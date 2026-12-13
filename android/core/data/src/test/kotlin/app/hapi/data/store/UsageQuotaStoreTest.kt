@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.data.store

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import app.hapi.protocol.wire.UsageQuotasResponse
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class UsageQuotaStoreTest {
    private fun settings(value: Boolean?) = HubSettings(false, false, agentQuotaAutoRefresh = value)

    @Test
    fun `toggle waits for the confirmed setting and publishes only the PUT response`() = runTest {
        val initial = CompletableDeferred<HubSettings>()
        val saved = CompletableDeferred<HubSettings>()
        val requests = mutableListOf<UpdateHubSettingsRequest>()
        val quotaReads = mutableListOf<Boolean>()
        val store = UsageQuotaStore(
            scope = this,
            nowMs = { testScheduler.currentTime },
            loadQuotas = {
                quotaReads += it
                UsageQuotasResponse(emptyList())
            },
            loadHubSettings = { initial.await() },
            updateHubSettings = {
                requests += it
                saved.await()
            },
        )

        store.revalidate(this)
        store.setAutoRefresh(false)
        runCurrent()
        assertTrue(store.autoRefresh.value.loading)
        assertFalse(store.autoRefresh.value.canChange)
        assertEquals(emptyList(), requests)
        initial.complete(settings(true))
        runCurrent()
        assertTrue(store.autoRefresh.value.canChange)

        store.setAutoRefresh(false)
        store.setAutoRefresh(false)
        store.retryAutoRefresh(this)
        runCurrent()
        assertEquals(listOf(UpdateHubSettingsRequest(agentQuotaAutoRefresh = false)), requests)
        assertEquals(true, store.autoRefresh.value.enabled)
        assertTrue(store.autoRefresh.value.saving)
        assertFalse(store.autoRefresh.value.canChange)

        saved.complete(settings(false))
        runCurrent()
        assertEquals(false, store.autoRefresh.value.enabled)
        assertFalse(store.autoRefresh.value.saving)
        store.refreshQuotas()
        runCurrent()
        assertEquals(listOf(false, true), quotaReads) // The toggles themselves do not fetch quotas.
    }

    @Test
    fun `missing and failed reads stay unknown, then explicit retry recovers`() = runTest {
        val error = ApiError(503)
        var reads = 0
        var writes = 0
        val store = UsageQuotaStore(
            scope = this,
            nowMs = { testScheduler.currentTime },
            loadQuotas = { UsageQuotasResponse(emptyList()) },
            loadHubSettings = {
                when (reads++) {
                    0 -> throw error
                    1 -> settings(null)
                    else -> settings(false)
                }
            },
            updateHubSettings = {
                writes++
                settings(it.agentQuotaAutoRefresh)
            },
        )

        store.revalidate(this)
        runCurrent()
        assertNull(store.autoRefresh.value.enabled)
        assertEquals(error, store.autoRefresh.value.loadFailure)
        assertFalse(store.autoRefresh.value.canChange)
        store.setAutoRefresh(true)
        assertEquals(1, reads) // No implicit retries.

        store.retryAutoRefresh(this)
        runCurrent()
        assertNull(store.autoRefresh.value.enabled)
        assertNull(store.autoRefresh.value.loadFailure)
        assertFalse(store.autoRefresh.value.canChange)
        store.setAutoRefresh(true)

        store.retryAutoRefresh(this)
        runCurrent()
        assertEquals(false, store.autoRefresh.value.enabled)
        assertTrue(store.autoRefresh.value.canChange)
        assertEquals(0, writes)
    }

    @Test
    fun `a rejected change keeps the last confirmed value and a later change clears its error`() = runTest {
        val error = ApiError(403, body = """{"error":"Owner only"}""")
        var puts = 0
        val store = UsageQuotaStore(
            scope = this,
            nowMs = { testScheduler.currentTime },
            loadQuotas = { UsageQuotasResponse(emptyList()) },
            loadHubSettings = { settings(true) },
            updateHubSettings = {
                if (puts++ == 0) throw error
                settings(it.agentQuotaAutoRefresh)
            },
        )
        store.revalidate(this)
        runCurrent()
        store.setAutoRefresh(false)
        runCurrent()
        assertEquals(true, store.autoRefresh.value.enabled)
        assertEquals(error, store.autoRefresh.value.saveFailure)
        assertFalse(store.autoRefresh.value.saving)
        assertEquals(1, puts)

        store.setAutoRefresh(false)
        runCurrent()
        assertEquals(false, store.autoRefresh.value.enabled)
        assertNull(store.autoRefresh.value.saveFailure)
        assertEquals(2, puts)
    }
}
