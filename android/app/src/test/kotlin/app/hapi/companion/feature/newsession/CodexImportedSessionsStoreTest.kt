@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package app.hapi.companion.feature.newsession

import androidx.datastore.core.DataStoreFactory
import androidx.datastore.core.InterProcessCoordinator
import androidx.datastore.core.ReadScope
import androidx.datastore.core.Storage
import androidx.datastore.core.StorageConnection
import androidx.datastore.core.WriteScope
import androidx.datastore.core.createSingleProcessCoordinator
import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.preferencesOf
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.File
import kotlin.coroutines.CoroutineContext
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * Memory-store semantics for the imported-markers map (web
 * `web/src/lib/codexImportedSessions.ts`): blank ids skipped, ids trimmed,
 * clear is a no-op for absent ids. Plus per-hub isolation of the DataStore
 * twin (review: "scope imported markers per hub"): two stores over one
 * temp-file DataStore, differing only in their `hubKey`, must never observe
 * each other's markers — the Android twin of the web's per-origin
 * localStorage — including across a cold restart and under a corrupt blob.
 */
class CodexImportedSessionsStoreTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `mark imported skips blanks and stamps every kept id`() = runTest {
        val store = MemoryCodexImportedSessionsStore()
        assertTrue(store.markers.value.isEmpty())

        store.markImported(listOf(" a ", "", "   ", "b"), importedAt = 5L)
        assertEquals(mapOf("a" to 5L, "b" to 5L), store.markers.value)

        // Re-importing refreshes the timestamp.
        store.markImported(listOf("a"), importedAt = 9L)
        assertEquals(mapOf("a" to 9L, "b" to 5L), store.markers.value)
    }

    @Test
    fun `clear marker only removes what is present`() = runTest {
        val store = MemoryCodexImportedSessionsStore()
        store.markImported(listOf("a", "b"), importedAt = 1L)

        store.clearMarker("missing")
        assertEquals(mapOf("a" to 1L, "b" to 1L), store.markers.value)

        store.clearMarker("a")
        assertEquals(mapOf("b" to 1L), store.markers.value)
    }

    @Test
    fun `markers partition per hub and clearing one hub leaves the other intact`() = runTest {
        val scope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { storeFile("hubs") }
            val hubA = DataStoreCodexImportedSessionsStore(dataStore, scope, hubKey = "https://hub-a.example")
            val hubB = DataStoreCodexImportedSessionsStore(dataStore, scope, hubKey = "https://hub-b.example")

            hubA.markImported(listOf("thread-1", "thread-2"), importedAt = 1_000L)
            // The collector runs on the real IO scope; await its emission.
            assertEquals(
                mapOf("thread-1" to 1_000L, "thread-2" to 1_000L),
                hubA.markers.first { it.isNotEmpty() },
            )

            // hubB never sees hubA's import: the same thread id stays
            // selectable (not badged) there.
            assertEquals(emptyMap(), hubB.markers.value)

            // hubB importing the same thread id stays local to hubB.
            hubB.markImported(listOf("thread-1"), importedAt = 2_000L)
            assertEquals(mapOf("thread-1" to 2_000L), hubB.markers.first { it.isNotEmpty() })
            assertEquals(1_000L, hubA.markers.value["thread-1"])

            // Clearing on one hub must not touch the other hub's markers.
            hubB.clearMarker("thread-1")
            assertEquals(emptyMap(), hubB.markers.first { it.isEmpty() })
            assertEquals(1_000L, hubA.markers.value["thread-1"])
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `markers survive a cold start and stay hub-scoped across restarts`() = runTest {
        val file = storeFile("cold")

        val firstScope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = firstScope) { file }
            val hubA = DataStoreCodexImportedSessionsStore(dataStore, firstScope, hubKey = "https://hub-a.example")
            val hubB = DataStoreCodexImportedSessionsStore(dataStore, firstScope, hubKey = "https://hub-b.example")
            hubA.markImported(listOf("thread-9"), importedAt = 42L)
            hubB.markImported(listOf("thread-9"), importedAt = 43L)
            assertEquals(mapOf("thread-9" to 42L), hubA.markers.first { it.isNotEmpty() })
            assertEquals(mapOf("thread-9" to 43L), hubB.markers.first { it.isNotEmpty() })
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": a fresh DataStore over the same file reloads
        // each hub's own markers — and only those.
        val secondScope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = secondScope) { file }
            val hubA = DataStoreCodexImportedSessionsStore(dataStore, secondScope, hubKey = "https://hub-a.example")
            val hubB = DataStoreCodexImportedSessionsStore(dataStore, secondScope, hubKey = "https://hub-b.example")
            assertEquals(mapOf("thread-9" to 42L), hubA.markers.first { it.isNotEmpty() })
            assertEquals(mapOf("thread-9" to 43L), hubB.markers.first { it.isNotEmpty() })
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `corrupt hub blob degrades to empty markers without touching other hubs`() = runTest {
        val scope = newScope()
        try {
            val dataStore = PreferenceDataStoreFactory.create(scope = scope) { storeFile("corrupt") }
            // Sabotage exactly hubA's blob; hubB's stays absent.
            dataStore.edit {
                it[stringPreferencesKey("codex_imported_sessions:https://hub-a.example")] = "{not json"
            }
            val hubA = DataStoreCodexImportedSessionsStore(dataStore, scope, hubKey = "https://hub-a.example")
            val hubB = DataStoreCodexImportedSessionsStore(dataStore, scope, hubKey = "https://hub-b.example")

            hubB.markImported(listOf("thread-1"), importedAt = 1L)
            assertEquals(mapOf("thread-1" to 1L), hubB.markers.first { it.isNotEmpty() })
            // hubA degraded to empty (decode failure swallowed) — and its
            // next import rewrites the blob cleanly.
            assertEquals(emptyMap(), hubA.markers.value)
            hubA.markImported(listOf("thread-2"), importedAt = 5L)
            assertEquals(mapOf("thread-2" to 5L), hubA.markers.first { it.isNotEmpty() })
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    /**
     * Pins the write-through in [DataStoreCodexImportedSessionsStore.markImported]
     * to the dirty first read it exists for.
     *
     * DataStore 1.1.x `data` flow reads once up front
     * (`readState()`), then follows the in-memory cache with
     * `dropWhile { it is Data && it.version <= startState.version }`. A write bumps
     * the version counter *before* the file changes — `FileStorage.writeScope`
     * writes a scratch file and renames it only once the whole scope returns. A
     * reader whose first read lands in that window fails `tryLock`, reads the
     * still-old file and stamps it with the post-increment version:
     * `startState = Data(old, v + 1)`. The writer's own cache publish
     * `Data(new, v + 1)` is then swallowed by the version filter, so a
     * collector-only store never observes its own write: the first
     * `markers.first { it.isNotEmpty() }` after `markImported` hangs forever.
     *
     * [GatedStorage] replaces only the file IO — the real `DataStoreImpl`,
     * cache and single-process coordinator run unchanged — and parks the writer
     * inside the write scope (version bumped, content old) while the store's
     * collector takes its first read.
     */
    @Test
    fun `a first read racing a write still ends with the written markers`() = runTest {
        val hubKey = "https://hub-a.example"
        val key = stringPreferencesKey("codex_imported_sessions:$hubKey")
        val storage = GatedStorage(preferencesOf(key to """{"importedAt":{"thread-0":7}}"""))
        val dataStoreScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
        val dataStore = DataStoreFactory.create(storage = storage, scope = dataStoreScope)
        // Constructing the store launches its collector; park it until the writer
        // is inside the write scope.
        val held = HeldDispatcher()
        val storeScope = CoroutineScope(held + SupervisorJob())
        try {
            val store = DataStoreCodexImportedSessionsStore(dataStore, storeScope, hubKey = hubKey)

            val write = launch(Dispatchers.IO) { store.markImported(listOf("thread-1"), importedAt = 1L) }
            // Writer: lock held, version bumped, file still old.
            storage.writerInWriteScope.await()
            // The collector's first read happens in exactly that window.
            held.open()
            // Its one emission is the stale snapshot: pre-write content.
            assertEquals(mapOf("thread-0" to 7L), store.markers.first { it.isNotEmpty() })

            storage.releaseWriter.complete(Unit)
            write.join()

            // The cache's publish for this write is version-filtered for that
            // collector, so the fresh map can only arrive via the write-through.
            assertEquals(mapOf("thread-0" to 7L, "thread-1" to 1L), store.markers.value)
        } finally {
            storeScope.cancel()
            dataStoreScope.cancel()
        }
    }
}

/** Holds every dispatched task until [open]; afterwards runs it on [Dispatchers.IO]. */
private class HeldDispatcher : CoroutineDispatcher() {
    private val lock = Any()
    private val held = ArrayDeque<Pair<CoroutineContext, Runnable>>()
    private var opened = false

    override fun dispatch(context: CoroutineContext, block: Runnable) {
        val runNow = synchronized(lock) {
            if (opened) {
                true
            } else {
                held.addLast(context to block)
                false
            }
        }
        if (runNow) Dispatchers.IO.dispatch(context, block)
    }

    fun open() {
        val pending = synchronized(lock) {
            opened = true
            val copy = held.toList()
            held.clear()
            copy
        }
        pending.forEach { (context, block) -> Dispatchers.IO.dispatch(context, block) }
    }
}

/**
 * A [Storage] whose "file" is one in-memory [Preferences]. `writeScope` mirrors
 * `FileStorage.writeScope`: the new value only becomes visible once the whole
 * scope has returned — i.e. after DataStore bumped the version and published to
 * its cache — so a reader in the meantime sees the old content under the new
 * version. The writer is parked inside [WriteScope.writeData] (after the version
 * bump) until [releaseWriter] completes.
 */
private class GatedStorage(initial: Preferences) : Storage<Preferences> {
    val writerInWriteScope = CompletableDeferred<Unit>()
    val releaseWriter = CompletableDeferred<Unit>()

    @Volatile
    private var content: Preferences = initial
    private val coordinator: InterProcessCoordinator =
        createSingleProcessCoordinator("/tmp/gated-codex-markers-${System.nanoTime()}")

    override fun createConnection(): StorageConnection<Preferences> =
        object : StorageConnection<Preferences> {
            override val coordinator: InterProcessCoordinator
                get() = this@GatedStorage.coordinator

            override suspend fun <R> readScope(block: suspend ReadScope<Preferences>.(Boolean) -> R): R =
                block(
                    object : ReadScope<Preferences> {
                        override suspend fun readData(): Preferences = content
                        override fun close() = Unit
                    },
                    false,
                )

            override suspend fun writeScope(block: suspend WriteScope<Preferences>.() -> Unit) {
                var pending: Preferences? = null
                block(
                    object : WriteScope<Preferences> {
                        override suspend fun readData(): Preferences = content
                        override suspend fun writeData(value: Preferences) {
                            writerInWriteScope.complete(Unit)
                            releaseWriter.await()
                            pending = value
                        }
                        override fun close() = Unit
                    },
                )
                pending?.let { content = it }
            }

            override fun close() = Unit
        }
}

