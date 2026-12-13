package app.hapi.companion.feature.sessions

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive

/**
 * Per-directory-group display settings for the grouped session list (web
 * `lib/groupSettings.ts`): the pin that floats a group to the top, and the
 * name that overrides the directory's own. Groups are derived on the client
 * from session metadata, keyed `${machineId}::${directory}` — the hub has no
 * group entity — so both live with the client's other per-hub preferences.
 */
data class GroupDisplaySettings(
    /** Group key → the name shown instead of the directory's. */
    val names: Map<String, String> = emptyMap(),
    /** Group keys floated above the rest, in the order they already have. */
    val pinned: Set<String> = emptySet(),
)

interface SessionGroupDisplayPrefs {

    /** Every group's display settings for one hub (the whole map, keyed by group key). */
    fun settings(hubKey: String): Flow<GroupDisplaySettings>

    /** Name a group, or null to go back to the directory's own name. */
    suspend fun setName(hubKey: String, groupKey: String, name: String?)

    /** Float a group to the top, or stop doing so. */
    suspend fun setPinned(hubKey: String, groupKey: String, pinned: Boolean)

    suspend fun replace(hubKey: String, settings: GroupDisplaySettings)

    companion object {
        /**
         * `{"<group key>": {"name": "…", "pinned": true}}`, the web's localStorage
         * shape; a name that is blank or an entry that says nothing is dropped.
         */
        fun encode(settings: GroupDisplaySettings): String {
            val groups = (settings.names.keys + settings.pinned).associateWith { key ->
                val entry = buildMap<String, JsonPrimitive> {
                    settings.names[key]?.takeIf { it.isNotBlank() }?.let { put("name", JsonPrimitive(it)) }
                    if (key in settings.pinned) put("pinned", JsonPrimitive(true))
                }
                JsonObject(entry)
            }.filterValues { it.isNotEmpty() }
            return JsonObject(groups).toString()
        }

        /** Non-object payloads, other types and blank names degrade to what the web would read. */
        fun decode(raw: String?): GroupDisplaySettings {
            if (raw == null) return GroupDisplaySettings()
            val element = try {
                Json.parseToJsonElement(raw)
            } catch (_: Exception) {
                return GroupDisplaySettings()
            }
            if (element !is JsonObject) return GroupDisplaySettings()
            val names = mutableMapOf<String, String>()
            val pinned = mutableSetOf<String>()
            element.forEach { (key, value) ->
                val entry = value as? JsonObject ?: return@forEach
                (entry["name"] as? JsonPrimitive)?.takeIf { it.isString }?.content
                    ?.trim()?.takeIf { it.isNotEmpty() }?.let { names[key] = it }
                if ((entry["pinned"] as? JsonPrimitive)?.takeUnless { it.isString }?.booleanOrNull == true) pinned += key
            }
            return GroupDisplaySettings(names = names, pinned = pinned)
        }
    }
}

/** In-memory implementation for tests and previews. */
class InMemorySessionGroupDisplayPrefs : SessionGroupDisplayPrefs {
    private val state = MutableStateFlow<Map<String, GroupDisplaySettings>>(emptyMap())

    override suspend fun replace(hubKey: String, settings: GroupDisplaySettings) {
        state.update { it + (hubKey to settings) }
    }

    override fun settings(hubKey: String): Flow<GroupDisplaySettings> =
        state.map { it[hubKey] ?: GroupDisplaySettings() }

    override suspend fun setName(hubKey: String, groupKey: String, name: String?) {
        val current = state.value[hubKey] ?: GroupDisplaySettings()
        val names = current.names.toMutableMap()
        if (name.isNullOrBlank()) names.remove(groupKey) else names[groupKey] = name.trim()
        state.value = state.value + (hubKey to current.copy(names = names))
    }

    override suspend fun setPinned(hubKey: String, groupKey: String, pinned: Boolean) {
        val current = state.value[hubKey] ?: GroupDisplaySettings()
        val pinnedKeys = current.pinned.toMutableSet()
        if (pinned) pinnedKeys += groupKey else pinnedKeys -= groupKey
        state.value = state.value + (hubKey to current.copy(pinned = pinnedKeys))
    }
}
