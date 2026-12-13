package app.hapi.data.store

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/**
 * The agy announcement fan-out (web `applyAgyCatalogAnnouncement` +
 * `refreshAllAgyCatalogs`): one read per machine per burst, nobody listening
 * means nothing asked for.
 */
class AgyCatalogAnnouncementsTest {

    private fun TestScope.announcements(debounceMs: Long = 100): AgyCatalogAnnouncements =
        AgyCatalogAnnouncements(CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)), debounceMs)

    @Test
    fun `a machine's burst of announcements is one refresh, after the window closes`() = runTest {
        val announcements = announcements()
        val seen = mutableListOf<AgyCatalogRefresh>()
        backgroundScope.launch { announcements.refreshes.collect { seen += it } }
        runCurrent()

        announcements.announce("m1")
        advanceTimeBy(50)
        announcements.announce("m1")
        advanceTimeBy(50)
        announcements.announce("m1")
        advanceTimeBy(99)
        runCurrent()
        // Nothing is read while the machine is still announcing.
        assertEquals(emptyList(), seen)

        advanceTimeBy(2)
        runCurrent()
        assertEquals(listOf<AgyCatalogRefresh>(AgyCatalogRefresh.Machine("m1")), seen)

        advanceUntilIdle()
        assertEquals(1, seen.size)
    }

    @Test
    fun `two machines never share a window`() = runTest {
        val announcements = announcements()
        val seen = mutableListOf<AgyCatalogRefresh>()
        backgroundScope.launch { announcements.refreshes.collect { seen += it } }
        runCurrent()

        announcements.announce("m1")
        announcements.announce("m2")
        advanceTimeBy(101)
        runCurrent()

        assertEquals(2, seen.size)
        assertEquals(setOf(AgyCatalogRefresh.Machine("m1"), AgyCatalogRefresh.Machine("m2")), seen.toSet())
    }

    @Test
    fun `a gap reads every open catalog`() = runTest {
        val announcements = announcements()
        val seen = mutableListOf<AgyCatalogRefresh>()
        backgroundScope.launch { announcements.refreshes.collect { seen += it } }
        runCurrent()

        announcements.announceAll()
        advanceTimeBy(101)
        runCurrent()

        assertEquals(listOf<AgyCatalogRefresh>(AgyCatalogRefresh.All), seen)
    }

    @Test
    fun `an announcement no picker holds is not replayed to one opened later`() = runTest {
        val announcements = announcements()
        announcements.announce("m1")
        advanceUntilIdle()

        // A picker that opens now reads the catalog itself (its own load); the
        // announcement it missed is not handed to it, so nothing asks twice.
        val seen = mutableListOf<AgyCatalogRefresh>()
        backgroundScope.launch { announcements.refreshes.collect { seen += it } }
        runCurrent()
        advanceUntilIdle()

        assertEquals(emptyList(), seen)
    }

    @Test
    fun `an empty machine id is ignored`() = runTest {
        val announcements = announcements()
        val seen = mutableListOf<AgyCatalogRefresh>()
        backgroundScope.launch { announcements.refreshes.collect { seen += it } }
        runCurrent()

        announcements.announce("")
        advanceUntilIdle()

        assertEquals(emptyList(), seen)
    }
}
