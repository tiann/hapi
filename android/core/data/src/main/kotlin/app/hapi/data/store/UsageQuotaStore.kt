package app.hapi.data.store

import app.hapi.data.api.ApiError
import app.hapi.data.api.HapiApi
import app.hapi.protocol.wire.HubSettings
import app.hapi.protocol.wire.UpdateHubSettingsRequest
import app.hapi.protocol.wire.UsageQuotasResponse
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Last usable quota response, retained during a refresh or a transient failure. */
data class UsageQuotaSnapshotState(
    val snapshot: UsageQuotasResponse? = null,
    val loading: Boolean = true,
    val failure: Exception? = null,
)

/** The switch reflects only a confirmed hub value, never the pending PUT or an assumed default. */
data class QuotaAutoRefreshState(
    val enabled: Boolean? = null,
    val loading: Boolean = true,
    val saving: Boolean = false,
    val loadFailure: Exception? = null,
    val saveFailure: Exception? = null,
) {
    val canChange: Boolean get() = enabled != null && !loading && !saving
}

/**
 * Per-hub cache for Settings → Usage, mirroring the web's two independent queries. Stale
 * time is checked only on page entry/reconnect; there is no Usage polling timer. Passive
 * quota reads always go through the hub (which decides whether to probe or read cache).
 */
class UsageQuotaStore(
    private val scope: CoroutineScope,
    private val loadQuotas: suspend (refresh: Boolean) -> UsageQuotasResponse,
    private val loadHubSettings: suspend () -> HubSettings,
    private val updateHubSettings: suspend (UpdateHubSettingsRequest) -> HubSettings,
    /**
     * The monotonic reading the two stale windows are measured on — a boot uptime in
     * milliseconds (`MonotonicClock`, or the test scheduler's virtual clock).
     *
     * Required: as a default it was silently inherited, and the mockable `android.jar`
     * answers `0` for it in a JVM test (the switch that allowed that,
     * `unitTests.isReturnDefaultValues`, is gone from both modules), so a forgotten
     * wiring site read as "never stale" in every test and "cache is always fresh" on a
     * device whose readings were never wired (`HubGraph` names the source,
     * `ClockWiringTest`).
     */
    nowMs: () -> Long,
) {
    constructor(api: HapiApi, scope: CoroutineScope, nowMs: () -> Long) : this(
        scope = scope,
        loadQuotas = api::getUsageQuotas,
        loadHubSettings = api::getHubSettings,
        updateHubSettings = api::updateHubSettings,
        nowMs = nowMs,
    )

    private val quotaQuery = Query(UsageQuotaSnapshotState(), 60_000L, nowMs)
    val quotas = quotaQuery.state

    private val settingsQuery = Query(QuotaAutoRefreshState(), 30_000L, nowMs)
    val autoRefresh = settingsQuery.state

    /** Cancel passive reads when the page observer leaves, while keeping confirmed results for re-entry. */
    fun revalidate(observerScope: CoroutineScope) {
        readAutoRefresh(observerScope)
        readQuotas(observerScope, refresh = false)
    }

    fun refreshQuotas() = readQuotas(scope, refresh = true)

    private fun readQuotas(requestScope: CoroutineScope, refresh: Boolean) {
        quotaQuery.run(
            scope = requestScope,
            useCache = { !refresh && it.snapshot != null },
            retryCancelledFlight = !refresh,
            pending = { it.copy(loading = true, failure = null) },
            fetch = { UsageQuotaSnapshotState(snapshot = loadQuotas(refresh), loading = false) },
            onFailure = { previous, error ->
                val status = (error as? ApiError)?.status
                UsageQuotaSnapshotState(
                    snapshot = previous.snapshot.takeUnless { status == 401 || status == 403 || status == 404 },
                    loading = false,
                    failure = error,
                )
            },
        )
    }

    fun retryAutoRefresh(observerScope: CoroutineScope) = readAutoRefresh(observerScope, force = true)

    private fun readAutoRefresh(requestScope: CoroutineScope, force: Boolean = false) {
        settingsQuery.run(
            scope = requestScope,
            useCache = { !force },
            retryCancelledFlight = true,
            pending = { it.copy(loading = true, loadFailure = null) },
            fetch = { QuotaAutoRefreshState(enabled = loadHubSettings().agentQuotaAutoRefresh, loading = false) },
            onFailure = { previous, error -> previous.copy(loading = false, loadFailure = error) },
        )
    }

    fun setAutoRefresh(enabled: Boolean) {
        settingsQuery.run(
            scope = scope,
            pending = { state ->
                state.takeIf { it.canChange && (it.enabled != enabled || it.saveFailure != null) }
                    ?.copy(saving = true, saveFailure = null)
            },
            fetch = {
                val settings = updateHubSettings(UpdateHubSettingsRequest(agentQuotaAutoRefresh = enabled))
                QuotaAutoRefreshState(enabled = settings.agentQuotaAutoRefresh, loading = false)
            },
            onFailure = { previous, error -> previous.copy(saving = false, saveFailure = error) },
        )
    }

    /** One flight per query key; settings reads and writes share the same gate. */
    private class Query<S : Any>(initial: S, private val staleMs: Long, private val nowMs: () -> Long) {
        private val mutableState = MutableStateFlow(initial)
        val state = mutableState.asStateFlow()

        // The flight completes only after both the state and the gate have settled.
        private val flight = AtomicReference<CompletableDeferred<Boolean>?>(null)
        private var confirmedAtMs: Long? = null

        fun run(
            scope: CoroutineScope,
            useCache: (S) -> Boolean = { false },
            retryCancelledFlight: Boolean = false,
            pending: (S) -> S?,
            fetch: suspend () -> S,
            onFailure: (S, Exception) -> S,
        ) {
            val completion = CompletableDeferred<Boolean>()
            val current = flight.getAndUpdate { it ?: completion }
            if (current != null) {
                if (retryCancelledFlight) scope.launch {
                    if (current.await()) run(scope, useCache, true, pending, fetch, onFailure)
                }
                return
            }
            val previous = mutableState.value
            val fresh = useCache(previous) && confirmedAtMs?.let { nowMs() - it < staleMs } == true
            val inProgress = if (fresh) null else pending(previous)
            if (inProgress == null) {
                finish(completion, cancelled = false)
                return
            }
            mutableState.value = inProgress
            scope.launch {
                val result = try {
                    val response = fetch()
                    ensureActive()
                    confirmedAtMs = nowMs()
                    response
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    ensureActive()
                    onFailure(previous, error)
                }
                mutableState.value = result
            }.invokeOnCompletion { failure ->
                // Also runs if the observer is cancelled before the coroutine starts.
                if (failure != null) mutableState.compareAndSet(inProgress, previous)
                finish(completion, cancelled = failure is CancellationException)
            }
        }

        private fun finish(completion: CompletableDeferred<Boolean>, cancelled: Boolean) {
            flight.set(null)
            completion.complete(cancelled)
        }
    }
}
