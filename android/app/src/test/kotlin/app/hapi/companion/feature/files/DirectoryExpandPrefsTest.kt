package app.hapi.companion.feature.files

import androidx.datastore.preferences.core.PreferenceDataStoreFactory
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/**
 * Expanded-directory set round-trips against a real temp-file Preferences
 * DataStore (pure JVM), plus the pure encode/decode degradation rules — the
 * web sessionStorage `hapi-dir-expanded-{sessionId}` JSON-array twin
 * (`DirectoryTree.tsx` `readExpanded`: non-array payloads fall back to the
 * root-only default).
 */
class DirectoryExpandPrefsTest {

    @get:Rule
    val tmp = TemporaryFolder()

    private fun newScope(): CoroutineScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    private fun storeFile(name: String): File = File(tmp.root, "$name.preferences_pb")

    @Test
    fun `encode emits a json string array and decode restores it`() {
        val paths = setOf("", "src", "src/main")
        // setOf is insertion-ordered, so the wire form is deterministic.
        assertEquals("""["","src","src/main"]""", DirectoryExpandPrefs.encode(paths))
        assertEquals(paths, DirectoryExpandPrefs.decode(DirectoryExpandPrefs.encode(paths)))
    }

    @Test
    fun `decode degrades non-array payloads to the default`() {
        assertEquals(emptySet(), DirectoryExpandPrefs.decode(null))
        assertEquals(emptySet(), DirectoryExpandPrefs.decode("not json at all"))
        assertEquals(emptySet(), DirectoryExpandPrefs.decode("""{"paths":["src"]}"""))
        assertEquals(emptySet(), DirectoryExpandPrefs.decode("42"))
        // Non-string array elements drop out; string ones survive.
        assertEquals(setOf("src"), DirectoryExpandPrefs.decode("""["src",7,null,true]"""))
        // Duplicates collapse (a set never re-expands them).
        assertEquals(setOf("a"), DirectoryExpandPrefs.decode("""["a","a"]"""))
    }

    @Test
    fun `expanded set round-trips per hub and session and survives a cold start`() = runTest {
        val file = storeFile("expand")

        val firstScope = newScope()
        try {
            val prefs = DirectoryExpandPrefs(PreferenceDataStoreFactory.create(scope = firstScope) { file })
            assertEquals(emptySet(), prefs.expandedPaths("https://a.example", "s1").first())

            prefs.setExpandedPaths("https://a.example", "s1", setOf("", "src"))
            assertEquals(setOf("", "src"), prefs.expandedPaths("https://a.example", "s1").first())

            // Another hub or session on the same store stays untouched
            // (Android pairs several hubs; web keys by session only).
            assertEquals(emptySet(), prefs.expandedPaths("https://b.example", "s1").first())
            assertEquals(emptySet(), prefs.expandedPaths("https://a.example", "s2").first())
            prefs.setExpandedPaths("https://b.example", "s2", setOf("docs"))
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // "Second process": a fresh DataStore over the same file.
        val secondScope = newScope()
        try {
            val prefs = DirectoryExpandPrefs(PreferenceDataStoreFactory.create(scope = secondScope) { file })
            assertEquals(setOf("", "src"), prefs.expandedPaths("https://a.example", "s1").first())
            assertEquals(setOf("docs"), prefs.expandedPaths("https://b.example", "s2").first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `evicts oldest sessions past maxEntries and refreshes recency on overwrite`() = runTest {
        val file = storeFile("expand-lru")
        val hub = "https://a.example"

        val firstScope = newScope()
        try {
            val store = PreferenceDataStoreFactory.create(scope = firstScope) { file }
            val prefs = DirectoryExpandPrefs(store, maxEntries = 3)

            prefs.setExpandedPaths(hub, "s1", setOf("a"))
            prefs.setExpandedPaths(hub, "s2", setOf("b"))
            prefs.setExpandedPaths(hub, "s3", setOf("c"))

            // Touch s1 so recency order becomes [s2, s3, s1].
            prefs.setExpandedPaths(hub, "s1", setOf("a", "a/sub"))

            // Writing s4 must evict s2 (least recently updated), keeping s3, s1, s4.
            prefs.setExpandedPaths(hub, "s4", setOf("d"))

            assertEquals(emptySet(), prefs.expandedPaths(hub, "s2").first())
            assertEquals(setOf("a", "a/sub"), prefs.expandedPaths(hub, "s1").first())
            assertEquals(setOf("c"), prefs.expandedPaths(hub, "s3").first())
            assertEquals(setOf("d"), prefs.expandedPaths(hub, "s4").first())

            val storedEntryKeys = store.data.first().asMap().keys.filter { it.name.startsWith("expanded:") }
            assertEquals(3, storedEntryKeys.size)
        } finally {
            firstScope.coroutineContext[Job]?.cancelAndJoin()
        }

        // Recency order survives cold start: writing s5 evicts s3 (next oldest).
        val secondScope = newScope()
        try {
            val store = PreferenceDataStoreFactory.create(scope = secondScope) { file }
            val prefs = DirectoryExpandPrefs(store, maxEntries = 3)

            prefs.setExpandedPaths(hub, "s5", setOf("e"))
            assertEquals(emptySet(), prefs.expandedPaths(hub, "s3").first())
            assertEquals(setOf("a", "a/sub"), prefs.expandedPaths(hub, "s1").first())
            assertEquals(setOf("d"), prefs.expandedPaths(hub, "s4").first())
            assertEquals(setOf("e"), prefs.expandedPaths(hub, "s5").first())
        } finally {
            secondScope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `collapsing all directories frees the session slot and corrupt order metadata self-heals`() = runTest {
        val file = storeFile("expand-reclaim")
        val hub = "https://a.example"
        val scope = newScope()
        try {
            val store = PreferenceDataStoreFactory.create(scope = scope) { file }
            val prefs = DirectoryExpandPrefs(store, maxEntries = 2)

            prefs.setExpandedPaths(hub, "s1", setOf("a"))
            prefs.setExpandedPaths(hub, "s2", setOf("b"))
            // Clearing s1 frees its slot so s3 does not evict s2.
            prefs.setExpandedPaths(hub, "s1", emptySet())
            prefs.setExpandedPaths(hub, "s3", setOf("c"))

            assertEquals(emptySet(), prefs.expandedPaths(hub, "s1").first())
            assertEquals(setOf("b"), prefs.expandedPaths(hub, "s2").first())
            assertEquals(setOf("c"), prefs.expandedPaths(hub, "s3").first())

            // Simulate pre-existing untracked entries + corrupt order key.
            store.edit { raw ->
                raw[stringPreferencesKey("expanded:$hub:legacy1")] = """["l1"]"""
                raw[stringPreferencesKey("expanded:$hub:legacy2")] = """["l2"]"""
                raw[stringPreferencesKey("expanded_order")] = "not-json"
            }

            // Next write must prune total entries back down to maxEntries (2).
            prefs.setExpandedPaths(hub, "s4", setOf("d"))
            val storedKeys = store.data.first().asMap().keys.filter { it.name.startsWith("expanded:") }
            assertEquals(2, storedKeys.size)
            assertEquals(setOf("d"), prefs.expandedPaths(hub, "s4").first())
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }

    @Test
    fun `default cap bounds DataStore growth to 200 persisted sessions`() = runTest {
        val file = storeFile("expand-default-cap")
        val hub = "https://a.example"
        val scope = newScope()
        try {
            val store = PreferenceDataStoreFactory.create(scope = scope) { file }
            val prefs = DirectoryExpandPrefs(store)

            assertEquals(200, DirectoryExpandPrefs.DEFAULT_MAX_ENTRIES)
            for (i in 1..205) {
                prefs.setExpandedPaths(hub, "s$i", setOf("dir/$i"))
            }

            val storedKeys = store.data.first().asMap().keys.filter { it.name.startsWith("expanded:") }
            assertEquals(200, storedKeys.size)
            for (i in 1..5) {
                assertEquals(emptySet(), prefs.expandedPaths(hub, "s$i").first())
            }
            for (i in 6..205) {
                assertEquals(setOf("dir/$i"), prefs.expandedPaths(hub, "s$i").first())
            }
        } finally {
            scope.coroutineContext[Job]?.cancelAndJoin()
        }
    }
}
