package app.hapi.data.store

import app.hapi.protocol.wire.SessionReadState
import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

class LastSeenStoreTest {
    @Test
    fun `observed revisions and outbox persist together and are scoped`() = runTest {
        val dir = Files.createTempDirectory("read-state").toFile()
        val store = LastSeenStore(backgroundScope, dir, "alice")
        store.markSeen("s1", 7)
        store.markSeen("s1", 3)
        store.flushPersistence()
        val cold = LastSeenStore(backgroundScope, dir, "alice")
        assertEquals(7, cold.lastSeenAt("s1"))
        assertEquals(7, cold.state.value.pending["s1"]?.request?.readRevision)
        assertEquals(0, LastSeenStore(backgroundScope, dir, "bob").lastSeenAt("s1"))
        assertEquals(0, LastSeenStore(backgroundScope, Files.createTempDirectory("hub-b").toFile(), "alice").lastSeenAt("s1"))
    }

    @Test
    fun `unread ignores metadata and includes running output`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val row = summary("s1", updatedAt = 999_999)
        assertFalse(LastSeenStore.isUnread(row, store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2), store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2, active = true, thinking = true), store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2, active = false, thinking = true), store.state.value))
        store.markSeen("s1", 1)
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2), store.state.value))
        assertFalse(LastSeenStore.isUnread(row.copy(contentRevision = 2, readState = SessionReadState(2, false, 1)), store.state.value))
        assertTrue(LastSeenStore.isUnread(row.copy(contentRevision = 2, readState = SessionReadState(2, true, 2)), store.state.value))
    }

    @Test
    fun `stale read cannot erase newer manual unread`() = runTest {
        val store = LastSeenStore(backgroundScope)
        store.markSeen("s1", 4, SessionReadState(version = 1))
        val row = summary("s1").copy(contentRevision = 4, readState = SessionReadState(4, true, 2))
        assertTrue(LastSeenStore.isUnread(row, store.state.value))
        store.markSeen("s1", 4, row.readState)
        assertFalse(LastSeenStore.isUnread(row, store.state.value))
    }

    @Test
    fun `old acknowledgement cannot delete a newer queued read`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val revisions = Channel<Long>(Channel.UNLIMITED)
        val first = CompletableDeferred<Unit>()
        store.configure("default") { _, request ->
            val revision = request.readRevision!!
            revisions.send(revision)
            if (request.readRevision == 3L) first.await()
            SessionReadState(revision, false, revision)
        }
        store.markSeen("s1", 3)
        assertEquals(3, revisions.receive())
        store.markSeen("s1", 4)
        first.complete(Unit)
        assertEquals(4, revisions.receive())
        store.state.first { it.pending.isEmpty() }
        assertEquals(4, store.state.value.server["s1"]?.readRevision)
    }

    @Test
    fun `persistence failure does not claim read`() = runTest {
        val file = Files.createTempFile("read-state", ".json").toFile()
        val store = LastSeenStore(backgroundScope, file)
        assertTrue(runCatching { store.markSeen("s1", 3) }.isFailure)
        assertEquals(0, store.lastSeenAt("s1"))
        assertTrue(store.state.value.pending.isEmpty())
    }

    // --------------------------------------- stack explicit unread marks ------

    @Test
    fun `markUnread parks the watermark and queues the server write`() = runTest {
        val store = LastSeenStore(backgroundScope)
        store.markSeen("s1", 1_000)

        store.markUnread("s1")

        // The watermark parks behind any live content so the row reads
        // unread through the plain revision comparison, and the wire request
        // sits in the durable outbox until a sender is configured.
        assertEquals(0, store.lastSeenAt("s1"))
        val pending = store.state.value.pending["s1"]
        assertEquals("unread", pending?.request?.type)
    }

    @Test
    fun `markAllSeen stamps every row at its current head`() = runTest {
        val store = LastSeenStore(backgroundScope)
        store.markUnread("manual")

        store.markAllSeen(
            listOf(
                summary("manual", updatedAt = 800).copy(contentRevision = 800),
                summary("fresh", updatedAt = 700).copy(contentRevision = 700),
            ),
        )

        assertEquals(800, store.lastSeenAt("manual"))
        assertEquals(700, store.lastSeenAt("fresh"))
        // The queued manual-unread write is superseded by the read at the head.
        assertEquals("read", store.state.value.pending["manual"]?.request?.type)
    }

    @Test
    fun `unread count collapses repeated ids`() = runTest {
        val store = LastSeenStore(backgroundScope)
        val sessions = listOf(
            summary("a", updatedAt = 100).copy(contentRevision = 100),
            summary("a", updatedAt = 300).copy(contentRevision = 300), // same id, newer view — one row after list dedup
            summary("b", updatedAt = 200).copy(contentRevision = 200),
        )
        // Production lists are deduped by id before counting; mirror that here.
        val deduped = sessions.associateBy { it.id }.map { (_, s) -> s.copy(contentRevision = sessions.filter { it.id == s.id }.maxOf { it.contentRevision ?: 0 }) }
        assertEquals(2, deduped.count { LastSeenStore.isUnread(it, store.state.value) })
        store.markSeen("a", 300)
        assertEquals(1, sessions.count { LastSeenStore.isUnread(it, store.state.value) })
    }

    @Test
    fun `read-state PUT is immediate on first mark and throttled to 5s thereafter with coalescing`() = runTest {
        val sent = mutableListOf<Pair<String, Long>>()
        val store = LastSeenStore(backgroundScope)
        store.configure("default") { id, req ->
            val rev = req.readRevision ?: 0L
            sent += id to rev
            SessionReadState(rev, false, rev)
        }

        // First markSeen goes out immediately (0ms).
        store.markSeen("s1", 1)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        // Rapid streaming revisions within 5s must coalesce and NOT fire yet.
        advanceTimeBy(1_000)
        store.markSeen("s1", 2)
        store.markSeen("s1", 3)
        store.markSeen("s1", 4)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent, "subsequent reads within 5s must be throttled")

        // Still throttled at 4,999ms.
        advanceTimeBy(3_999)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        // At 5,000ms, ONE coalesced PUT fires with the latest revision (4).
        advanceTimeBy(1)
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 4L), sent)
    }

    @Test
    fun `flush on leaving session and backgrounding sends coalesced read-state immediately`() = runTest {
        val sent = mutableListOf<Pair<String, Long>>()
        val store = LastSeenStore(backgroundScope)
        store.configure("default") { id, req ->
            val rev = req.readRevision ?: 0L
            sent += id to rev
            SessionReadState(rev, false, rev)
        }

        store.markSeen("s1", 1)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        // Throttled update for s1 -> leaving session calls flush("s1") -> sent immediately.
        store.markSeen("s1", 5)
        runCurrent()
        assertEquals(listOf("s1" to 1L), sent)

        store.flush("s1")
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 5L), sent)

        // Another throttled update -> backgrounding via setForeground(false) flushes immediately.
        store.markSeen("s1", 9)
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 5L), sent)

        store.setForeground(false)
        runCurrent()
        assertEquals(listOf("s1" to 1L, "s1" to 5L, "s1" to 9L), sent)
    }

    @Test
    fun `debounced local persistence collapses 20 streaming markSeen frames into 1 disk write`() = runTest {
        val dir = Files.createTempDirectory("read-state-debounce").toFile()
        val store = LastSeenStore(backgroundScope, dir, "default")
        for (rev in 1L..20L) {
            store.markSeen("s1", rev)
        }
        runCurrent()
        assertEquals(0, store.diskWriteCount, "rapid marks should wait for the 500ms debounce window")

        advanceTimeBy(500)
        runCurrent()
        // Wait for the Dispatchers.IO write launched by the 500ms debounce timer to complete.
        store.flushPersistence()
        assertEquals(1, store.diskWriteCount, "20 rapid streaming marks must collapse into 1 atomic disk write")
        val reloaded = LastSeenStore(backgroundScope, dir, "default")
        assertEquals(20L, reloaded.lastSeenAt("s1"))
    }
}
