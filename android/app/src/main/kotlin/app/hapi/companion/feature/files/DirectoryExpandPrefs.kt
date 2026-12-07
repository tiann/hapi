package app.hapi.companion.feature.files

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import java.io.IOException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive

/**
 * Process-wide directory-expand DataStore. Separate from `hapi_prefs` so the
 * bursty per-toggle writes (web persists on every expand/collapse) never
 * contend with the settings file (chat-drafts precedent).
 */
internal val Context.filesDirExpandDataStore: DataStore<Preferences> by preferencesDataStore(name = "files_dir_expand")

/**
 * Browse-tree expanded-directory set — the Android twin of web sessionStorage
 * `hapi-dir-expanded-{sessionId}` (web `DirectoryTree.tsx`: a JSON string
 * array of session-root-relative paths, default root-only, written on every
 * expand/collapse). Web keys by session only because a browser tab talks to
 * one hub; Android pairs several hubs, so entries are scoped `hub:session`
 * like the drafts store. Divergence: DataStore is durable where web's
 * sessionStorage dies with the tab — a longer-lived expand memory bounded to
 * [maxEntries] most-recently-updated sessions (LRU eviction on write) so the
 * preferences file cannot grow unboundedly across historical sessions. Corrupt
 * values degrade to the default root-only set.
 */
class DirectoryExpandPrefs(
    private val dataStore: DataStore<Preferences>,
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
) {
    init {
        require(maxEntries >= 1) { "maxEntries must be >= 1, got $maxEntries" }
    }

    fun expandedPaths(hubUrl: String, sessionId: String): Flow<Set<String>> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { prefs -> decode(prefs[key(hubUrl, sessionId)]) }
        .distinctUntilChanged()

    suspend fun setExpandedPaths(hubUrl: String, sessionId: String, paths: Set<String>) {
        val entryKeyName = keyName(hubUrl, sessionId)
        val entryKey = stringPreferencesKey(entryKeyName)
        dataStore.edit { prefs ->
            val existingKeys = prefs.asMap().keys
                .map { it.name }
                .filterTo(LinkedHashSet()) { it.startsWith(ENTRY_KEY_PREFIX) }

            val tracked = decodeOrder(prefs[ORDER_KEY])
                .filter { it in existingKeys }
                .distinct()
            val trackedSet = tracked.toHashSet()
            // Legacy/untracked entries (e.g. if ORDER_KEY was absent or corrupt)
            // sort deterministically ahead of tracked ones so they evict first.
            val untracked = existingKeys.filter { it !in trackedSet }.sorted()

            val order = ArrayDeque<String>(untracked.size + tracked.size + 1)
            for (name in untracked) order.addLast(name)
            for (name in tracked) order.addLast(name)
            order.remove(entryKeyName)

            if (paths.isEmpty()) {
                // Missing keys already decode to emptySet(); drop the slot cleanly.
                prefs.remove(entryKey)
            } else {
                prefs[entryKey] = encode(paths)
                order.addLast(entryKeyName)
            }

            while (order.size > maxEntries) {
                val evicted = order.removeFirst()
                prefs.remove(stringPreferencesKey(evicted))
            }

            if (order.isEmpty()) {
                prefs.remove(ORDER_KEY)
            } else {
                prefs[ORDER_KEY] = encodeOrder(order)
            }
        }
    }

    private fun keyName(hubUrl: String, sessionId: String): String =
        "$ENTRY_KEY_PREFIX$hubUrl:$sessionId"

    private fun key(hubUrl: String, sessionId: String): Preferences.Key<String> =
        stringPreferencesKey(keyName(hubUrl, sessionId))

    companion object {
        /** Upper bound on persisted `hub:session` expand entries kept in DataStore. */
        const val DEFAULT_MAX_ENTRIES: Int = 200

        private const val ENTRY_KEY_PREFIX = "expanded:"
        private val ORDER_KEY = stringPreferencesKey("expanded_order")

        fun encode(paths: Set<String>): String =
            JsonArray(paths.map { JsonPrimitive(it) }).toString()

        /** Non-array or non-string payloads degrade to the default (web `readExpanded`). */
        fun decode(raw: String?): Set<String> {
            if (raw == null) return emptySet()
            val array = try {
                Json.parseToJsonElement(raw)
            } catch (_: Exception) {
                return emptySet()
            }
            if (array !is JsonArray) return emptySet()
            val paths = array.mapNotNull { element ->
                (element as? JsonPrimitive)?.takeIf { it.isString }?.content
            }
            return paths.toSet()
        }

        private fun encodeOrder(order: Collection<String>): String =
            JsonArray(order.map { JsonPrimitive(it) }).toString()

        private fun decodeOrder(raw: String?): List<String> {
            if (raw == null) return emptyList()
            val array = try {
                Json.parseToJsonElement(raw)
            } catch (_: Exception) {
                return emptyList()
            }
            if (array !is JsonArray) return emptyList()
            return array.mapNotNull { element ->
                (element as? JsonPrimitive)?.takeIf { it.isString }?.content
            }
        }
    }
}
