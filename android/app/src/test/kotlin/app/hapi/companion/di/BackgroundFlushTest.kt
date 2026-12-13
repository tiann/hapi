package app.hapi.companion.di

import android.app.Application
import android.content.ComponentCallbacks2
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import app.hapi.companion.HapiApp
import app.hapi.data.auth.AuthEvents
import app.hapi.data.auth.InMemoryCredentialStore
import app.hapi.data.sse.SseSubscriptionKey
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionSummary
import app.hapi.protocol.wire.SyncEvents
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.encodeToString
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * **Android used to have no background flush at all** (2026-12-12 audit, A).
 *
 * iOS calls `SessionStore.flushPersistence()` from `enterBackground()`; on Android the only thing the
 * background transition flushed was `lastSeenStore` (`AppGraph`) — `sessions.json` was left to its 500 ms
 * debounce, so every state change from the last half second before a swipe-away was gone, and the next
 * cold start restored the list as it was *before* it. The audit's evidence was a grep: `flushPersistence`
 * had no production caller.
 *
 * So the assertion is behavioural and it is written to fail if that caller disappears again: the snapshot's
 * debounce is held open for an hour, which makes an explicit flush the **only** thing that can ever create
 * `sessions.json`. Background the graph and the file must appear with the row in it; take the flush out of
 * the background path and nothing ever writes, whatever the wait.
 *
 * The second half (`shouldFlushOnTrimMemory`) is the low-memory path: a process under pressure can be
 * reaped with the app still in front, before any lifecycle callback arrives.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
class BackgroundFlushTest {
    private val context get() = ApplicationProvider.getApplicationContext<Context>()

    private val hubUrl = "https://background-flush.example.test"

    /** Long enough that no test can wait it out: a write here is a flush or nothing. */
    private val heldDebounceMs = TimeUnit.HOURS.toMillis(1)

    private fun graph() = HubGraph(
        hubUrl = hubUrl,
        credentialStore = InMemoryCredentialStore(),
        authEvents = AuthEvents { _, _ -> },
        context = context,
        nowMs = { 1_000L },
        sessionSnapshotDebounceMs = heldDebounceMs,
    )

    /** The hub dir `HubGraph` derives from `filesDir`; the snapshot lives somewhere under it. */
    private fun snapshotRoot() = File(context.filesDir, "hubs")

    private fun sessionsSnapshot(): File? = snapshotRoot().walkTopDown()
        .firstOrNull { it.isFile && it.name == "sessions.json" }

    /** The background flush is launched on the graph's scope, so the write is awaited, not assumed. */
    private fun awaitSessionsSnapshot(timeoutMs: Long = 10_000): File? {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            sessionsSnapshot()?.let { return it }
            Thread.sleep(10)
        }
        return null
    }

    private fun addSession(graph: HubGraph, id: String) {
        val session = Session(
            id = id,
            namespace = "default",
            seq = 1,
            createdAt = 1,
            updatedAt = 1,
            active = true,
            activeAt = 0,
            metadata = null,
            metadataVersion = 1,
            agentState = null,
            agentStateVersion = 1,
            thinking = false,
            thinkingAt = 0,
            todosUpdatedAt = 0,
        )
        val data = HapiJson.encodeToString(session)
        val event = SyncEvents.parse("""{"type":"session-added","sessionId":"$id","data":$data}""")
        graph.sessionStore.applySessionEvent(SseSubscriptionKey.Global, event)
    }

    @Test
    fun `going to the background writes the session snapshot the debounce is still holding`() {
        val graph = graph()
        try {
            addSession(graph, "s1")
            assertEquals(listOf("s1"), graph.sessionStore.sessions.value.map { it.id })
            // The state change is in memory and on the debounce — the exact state a swipe-away killed.
            assertFalse(
                sessionsSnapshot()?.isFile == true,
                "the debounce must still be holding the write, or this test proves nothing",
            )

            graph.setLifecycleForeground(false)

            val snapshot = assertNotNull(
                awaitSessionsSnapshot(),
                "backgrounding must flush sessions.json; nothing else can write it for an hour",
            )
            val restored = HapiJson.decodeFromString(
                ListSerializer(SessionSummary.serializer()),
                snapshot.readText(),
            )
            assertEquals(
                listOf("s1"),
                restored.map { it.id },
                "the row the last state change produced is what the next cold start reads",
            )
        } finally {
            graph.close()
        }
    }

    @Test
    fun `nothing is written before the background transition`() {
        val graph = graph()
        try {
            addSession(graph, "s1")
            Thread.sleep(200)
            assertNull(
                sessionsSnapshot(),
                "with the debounce held open, only the background flush may write the snapshot",
            )
        } finally {
            graph.close()
        }
    }

    @Test
    fun `low memory flushes, a memory hint does not`() {
        assertFalse(
            HapiApp.shouldFlushOnTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_MODERATE),
            "a running-moderate trim is a hint, not the moment the process is about to go",
        )
        assertTrue(HapiApp.shouldFlushOnTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW))
        assertTrue(HapiApp.shouldFlushOnTrimMemory(ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL))
        assertTrue(HapiApp.shouldFlushOnTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN))
        assertTrue(HapiApp.shouldFlushOnTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND))
        assertTrue(HapiApp.shouldFlushOnTrimMemory(ComponentCallbacks2.TRIM_MEMORY_COMPLETE))
    }
}
