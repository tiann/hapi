package app.hapi.companion.feature.sessions

import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.data.network.NetworkProfile
import app.hapi.protocol.wire.SessionSummary
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit

/**
 * Wave 3 eager / baseline session prefetcher (`useEagerSessionPrefetch.ts` twin):
 * - When `baselineMode` is enabled, prefetches all unarchived sessions (up to [BASELINE_LIMIT]).
 * - When `eagerLoading` is enabled, prefetches all `active` sessions plus top [EAGER_TOP_N] recent sessions.
 * - Adapts concurrency to [NetworkProfile]: `SAVE_DATA` pauses prefetching, `SLOW` uses 1 slot,
 *   and `FAST` uses up to 2 concurrent slots with exponential backoff on failures.
 */
class EagerSessionPrefetcher(
    sessionsFlow: Flow<List<SessionSummary>>,
    displaySettingsFlow: Flow<DisplaySettings>,
    networkProfileFlow: Flow<NetworkProfile>,
    private val prefetchSession: suspend (String) -> Unit,
    private val scope: CoroutineScope,
    private val nowMs: () -> Long = System::currentTimeMillis,
    private val staggerMs: Long = DEFAULT_STAGGER_MS,
) {
    private val prefetchedAtMs = HashMap<String, Long>()
    private var consecutiveFailures = 0
    private var backoffUntilMs = 0L
    private var runnerJob: Job? = null

    init {
        val targetFlow = combine(
            sessionsFlow,
            displaySettingsFlow.map { it.eagerLoading to it.baselineMode }.distinctUntilChanged(),
            networkProfileFlow.distinctUntilChanged(),
        ) { sessions, (eager, baseline), profile ->
            Triple(selectTargets(sessions, eager, baseline), profile, eager || baseline)
        }
        runnerJob = scope.launch {
            targetFlow.collect { (targets, profile, enabled) ->
                if (!enabled || targets.isEmpty() || profile == NetworkProfile.SAVE_DATA) {
                    return@collect
                }
                val maxInFlight = if (profile == NetworkProfile.SLOW) 1 else 2
                prefetchBatch(targets, maxInFlight)
            }
        }
    }

    private suspend fun prefetchBatch(targets: List<String>, maxInFlight: Int) {
        val gate = Semaphore(maxInFlight)
        val jobs = mutableListOf<Job>()
        for (sessionId in targets) {
            val now = nowMs()
            if (now < backoffUntilMs) break
            val lastFetched = prefetchedAtMs[sessionId]
            if (lastFetched != null && now - lastFetched < STALE_TTL_MS) continue
            jobs += scope.launch {
                gate.withPermit {
                    if (nowMs() < backoffUntilMs) return@withPermit
                    try {
                        prefetchSession(sessionId)
                        prefetchedAtMs[sessionId] = nowMs()
                        consecutiveFailures = 0
                        backoffUntilMs = 0L
                    } catch (c: CancellationException) {
                        throw c
                    } catch (_: Exception) {
                        consecutiveFailures += 1
                        backoffUntilMs = nowMs() + backoffDelayMs(consecutiveFailures)
                    }
                    if (staggerMs > 0L) delay(staggerMs)
                }
            }
        }
        jobs.forEach { it.join() }
    }

    fun stop() {
        runnerJob?.cancel()
        runnerJob = null
    }

    companion object {
        const val EAGER_TOP_N = 5
        const val BASELINE_LIMIT = 50
        const val STALE_TTL_MS = 60_000L
        const val DEFAULT_STAGGER_MS = 200L
        private val BACKOFF_MS = longArrayOf(2_000L, 5_000L, 15_000L, 30_000L)

        fun backoffDelayMs(failures: Int): Long {
            val idx = (failures - 1).coerceIn(0, BACKOFF_MS.lastIndex)
            return BACKOFF_MS[idx]
        }

        fun selectTargets(
            sessions: List<SessionSummary>,
            eager: Boolean,
            baseline: Boolean,
        ): List<String> {
            if (!eager && !baseline) return emptyList()
            val sorted = sessions.sortedWith(
                compareByDescending<SessionSummary> { it.active }
                    .thenByDescending { it.updatedAt },
            )
            if (baseline) {
                return sorted.take(BASELINE_LIMIT).map { it.id }
            }
            val activeIds = sorted.filter { it.active }.map { it.id }
            val topIds = sorted.take(EAGER_TOP_N).map { it.id }
            return (activeIds + topIds).distinct()
        }
    }
}
