package app.hapi.companion.feature.sessions

import app.hapi.companion.feature.settings.DisplaySettings
import app.hapi.data.network.NetworkProfile
import app.hapi.protocol.wire.SessionSummary
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest

class EagerSessionPrefetcherTest {

    private fun summary(id: String, active: Boolean, updatedAt: Long) = SessionSummary(
        id = id,
        active = active,
        updatedAt = updatedAt,
    )

    @Test
    fun `selectTargets picks active plus top 5 in eager mode and all in baseline mode`() {
        val list = listOf(
            summary("a1", true, 100),
            summary("s1", false, 900),
            summary("s2", false, 800),
            summary("s3", false, 700),
            summary("s4", false, 600),
            summary("s5", false, 500),
            summary("s6", false, 400),
        )
        assertEquals(emptyList(), EagerSessionPrefetcher.selectTargets(list, eager = false, baseline = false))
        assertEquals(listOf("a1", "s1", "s2", "s3", "s4"), EagerSessionPrefetcher.selectTargets(list, eager = true, baseline = false))
        assertEquals(7, EagerSessionPrefetcher.selectTargets(list, eager = false, baseline = true).size)
    }

    @Test
    fun `prefetcher runs in eager mode and pauses on save data`(): Unit = runTest(UnconfinedTestDispatcher()) {
        val sessions = MutableStateFlow(listOf(summary("s1", true, 500), summary("s2", false, 400)))
        val settings = MutableStateFlow(DisplaySettings(eagerLoading = true))
        val profile = MutableStateFlow(NetworkProfile.SAVE_DATA)
        val fetched = mutableListOf<String>()

        val prefetcher = EagerSessionPrefetcher(
            sessionsFlow = sessions,
            displaySettingsFlow = settings,
            networkProfileFlow = profile,
            prefetchSession = { id -> fetched += id },
            scope = backgroundScope,
            staggerMs = 0L,
        )

        assertTrue(fetched.isEmpty())
        profile.value = NetworkProfile.FAST
        assertEquals(listOf("s1", "s2"), fetched)
        prefetcher.stop()
        Unit
    }
}
