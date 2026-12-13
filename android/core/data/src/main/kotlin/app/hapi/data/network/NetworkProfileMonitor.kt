package app.hapi.data.network

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class NetworkProfile {
    FAST,
    SLOW,
    SAVE_DATA,
}

class NetworkProfileMonitor(
    private val windowSize: Int = DEFAULT_WINDOW_SIZE,
    private val minSamples: Int = DEFAULT_MIN_SAMPLES,
    private val slowP75ThresholdMs: Long = DEFAULT_SLOW_P75_RTT_MS,
) {
    private val lock = Any()
    private val rttSamples = ArrayDeque<Long>()

    @Volatile private var saveData: Boolean = false
    @Volatile private var slowTransport: Boolean = false

    private val mutableProfile = MutableStateFlow(NetworkProfile.FAST)
    val profile: StateFlow<NetworkProfile> = mutableProfile.asStateFlow()

    fun currentProfile(): NetworkProfile = mutableProfile.value

    fun setSaveData(enabled: Boolean) {
        saveData = enabled
        recompute()
    }

    fun setSlowTransport(slow: Boolean) {
        slowTransport = slow
        recompute()
    }

    fun recordRttSample(rttMs: Long) {
        if (rttMs < 0L) return
        val clamped = rttMs.coerceAtMost(30_000L)
        synchronized(lock) {
            rttSamples.addLast(clamped)
            while (rttSamples.size > windowSize) {
                rttSamples.removeFirst()
            }
        }
        recompute()
    }

    fun slidingP75RttMs(): Long? {
        val sorted = synchronized(lock) {
            if (rttSamples.size < minSamples) return null
            rttSamples.sorted()
        }
        val idx = ((sorted.size * 3 + 3) / 4 - 1).coerceIn(0, sorted.lastIndex)
        return sorted[idx]
    }

    private fun recompute() {
        val next = when {
            saveData -> NetworkProfile.SAVE_DATA
            slowTransport -> NetworkProfile.SLOW
            (slidingP75RttMs() ?: 0L) >= slowP75ThresholdMs -> NetworkProfile.SLOW
            else -> NetworkProfile.FAST
        }
        if (mutableProfile.value != next) {
            mutableProfile.value = next
        }
    }

    companion object {
        const val DEFAULT_WINDOW_SIZE = 20
        const val DEFAULT_MIN_SAMPLES = 3
        const val DEFAULT_SLOW_P75_RTT_MS = 600L
    }
}
