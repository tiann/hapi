package app.hapi.data.store

import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.emptyPreferences
import androidx.datastore.preferences.core.stringPreferencesKey
import app.hapi.protocol.wire.Machine
import java.io.IOException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Machine id → display label cache — the native twin of the web's
 * `useMachineLabels` over its `hapi-machine-labels` localStorage key.
 *
 * The live machine list always wins, but the hub only returns **online**
 * runners and [MachineStore] drops a machine the moment it goes inactive, so
 * a session whose machine is gone (reinstalled CLI, stale sessions, a
 * sleep/wake gap) would fall back to an 8-character id prefix. The cache
 * keeps the last name each machine carried, and [MachineStore] writes it back
 * whenever the list loads or a rename lands.
 *
 * One JSON object under [LABELS_KEY] in the app-wide preferences — the same
 * key the settings backup transfers, so a backup import lands here and every
 * reader (list, chat header, filter menu) refreshes off [labels].
 */
class MachineLabelStore(
    private val dataStore: DataStore<Preferences>,
    scope: CoroutineScope,
) {
    /** The cached labels; emits on every write, a backup import included. */
    val labels: StateFlow<Map<String, String>> = dataStore.data
        .catch { error -> if (error is IOException) emit(emptyPreferences()) else throw error }
        .map { decode(it[LABELS_KEY]) }
        .stateIn(scope, SharingStarted.Eagerly, emptyMap())

    /**
     * Records the names of [machines] (the store's load and rename write-back).
     * A machine with no name of its own — no display name, no host — keeps
     * whatever was cached: an id prefix is not a name.
     */
    suspend fun record(machines: List<Machine>) {
        val titles = buildMap {
            for (machine in machines) machineTitle(machine)?.let { put(machine.id, it) }
        }
        if (titles.isEmpty()) return
        dataStore.edit { prefs ->
            val current = decode(prefs[LABELS_KEY])
            if (titles.all { (id, title) -> current[id] == title }) return@edit
            prefs[LABELS_KEY] = encode(current + titles)
        }
    }

    companion object {
        /** Web's localStorage key, kept as the preference name so a backup round-trips. */
        val LABELS_KEY: Preferences.Key<String> = stringPreferencesKey("hapi-machine-labels")

        /** Upper bound for one imported map (the Web-only residual bound, for the same reason). */
        const val MAX_LABELS_BYTES: Int = 64 * 1024

        /** The stored JSON object as a label map; anything unreadable is no labels at all. */
        fun decode(raw: String?): Map<String, String> {
            if (raw.isNullOrEmpty()) return emptyMap()
            val obj = runCatching { Json.parseToJsonElement(raw) as? JsonObject }.getOrNull()
                ?: return emptyMap()
            return buildMap {
                for ((id, value) in obj) {
                    val label = (value as? JsonPrimitive)?.takeIf { it.isString }?.content
                    if (id.isNotEmpty() && !label.isNullOrEmpty()) put(id, label)
                }
            }
        }

        /** The map as the stored JSON object. */
        fun encode(labels: Map<String, String>): String =
            JsonObject(labels.mapValues { (_, label) -> JsonPrimitive(label) }).toString()

        /**
         * A backup file's value as the stored blob: normalised to the string
         * map this cache reads, or `null` when nothing usable is in it (a
         * wrong JSON shape, no non-empty string values, or an oversized map).
         */
        fun sanitize(raw: String?): String? {
            val value = raw?.takeIf { it.toByteArray().size <= MAX_LABELS_BYTES } ?: return null
            val labels = decode(value)
            return labels.takeIf { it.isNotEmpty() }?.let(::encode)
        }
    }
}

/** Web `getMachineTitle`'s own-name step: display name, else the host — blank is no name. */
fun machineTitle(machine: Machine): String? =
    machine.metadata?.displayName?.trim()?.takeIf { it.isNotEmpty() }
        ?: machine.metadata?.host?.trim()?.takeIf { it.isNotEmpty() }

/**
 * Web `useMachineLabels`: the live rows win over the cache, and a machine
 * whose row is gone keeps its cached label. Only real names are merged — the
 * id prefix stays the reader's own fallback, so "unnamed" still means
 * unnamed.
 */
fun mergeMachineLabels(machines: List<Machine>, cached: Map<String, String>): Map<String, String> {
    if (machines.isEmpty()) return cached
    val merged = LinkedHashMap<String, String>(cached.size + machines.size)
    merged.putAll(cached)
    for (machine in machines) machineTitle(machine)?.let { merged[machine.id] = it }
    return merged
}
