package app.hapi.data.store

import app.hapi.data.sse.EngineEvent
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.data.sse.SyncEventRouter
import app.hapi.protocol.wire.SyncEvents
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
 * `machine-agy-models-updated` and the gap handshake, end to end from the
 * router to the pickers' fan-out (web `useSSE.ts:1263-1265`,
 * `App.tsx:479`).
 */
class AgyCatalogRoutingTest {

    private fun TestScope.hub(debounceMs: Long = 20): Triple<AgyCatalogAnnouncements, MutableList<AgyCatalogRefresh>, SyncEventRouter> {
        val announcements = AgyCatalogAnnouncements(
            CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)),
            debounceMs,
        )
        val seen = mutableListOf<AgyCatalogRefresh>()
        backgroundScope.launch { announcements.refreshes.collect { seen += it } }
        runCurrent()
        val targets = StoreSyncTargets(
            sessions = FakeSessionListStore(),
            machines = FakeMachineListStore(),
            scope = this,
            agyCatalogs = announcements,
        )
        return Triple(announcements, seen, SyncEventRouter(targets))
    }

    private fun sync(json: String) = EngineEvent.Sync(SyncEvents.parse(json))

    @Test
    fun `the machine's announcements reach the open picker once, after the window`() = runTest {
        val (_, seen, router) = hub(debounceMs = 20)
        val global = SseSubscriptionKey.Global

        router.route(global, sync("""{"type":"machine-agy-models-updated","machineId":"m1"}"""))
        router.route(global, sync("""{"type":"machine-agy-models-updated","machineId":"m1"}"""))
        advanceTimeBy(10)
        runCurrent()
        assertEquals(emptyList(), seen)

        advanceTimeBy(11)
        runCurrent()
        assertEquals(listOf<AgyCatalogRefresh>(AgyCatalogRefresh.Machine("m1")), seen)
    }

    @Test
    fun `a gap handshake reads every open catalog, on either pipe`() = runTest {
        val (_, seen, router) = hub()

        router.route(
            SseSubscriptionKey.Session("s1"),
            EngineEvent.Handshake(subscriptionId = "sub-s", resume = EngineEvent.Resume.Gap),
        )
        // The resync batch runs first, then the announcement's own window: the
        // delivery to the collectors is one more dispatcher hop.
        advanceUntilIdle()
        runCurrent()

        assertEquals(listOf<AgyCatalogRefresh>(AgyCatalogRefresh.All), seen)
    }

    @Test
    fun `a caught-up handshake asks for no catalog`() = runTest {
        val (_, seen, router) = hub()

        router.route(
            SseSubscriptionKey.Global,
            EngineEvent.Handshake(subscriptionId = "sub-g", resume = EngineEvent.Resume.Ok),
        )
        advanceUntilIdle()
        runCurrent()

        assertEquals(emptyList(), seen)
    }
}
