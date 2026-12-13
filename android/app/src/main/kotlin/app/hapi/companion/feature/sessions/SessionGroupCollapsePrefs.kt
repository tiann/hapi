package app.hapi.companion.feature.sessions

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive

/**
 * The two list sections above the directory groups that fold, and the stored
 * key each one answers to (web `hapi.closed-sections.v1`). `PINNED` holds the
 * sessions pinned everywhere, `IN_PROGRESS` the floating work section — both
 * are sections of their own, not directories, so they need keys that can never
 * collide with a group key (`machineId::directory`).
 */
enum class SessionSectionFold(val storedKey: String) {
    PINNED("pinned"),
    IN_PROGRESS("in-progress"),
    ;

    /** The section kind this fold stands for. */
    val kind: SessionSectionKind
        get() = when (this) {
            PINNED -> SessionSectionKind.PINNED
            IN_PROGRESS -> SessionSectionKind.IN_PROGRESS
        }

    companion object {
        /** The fold a section kind stands for, if it folds at all. */
        fun of(kind: SessionSectionKind): SessionSectionFold? = when (kind) {
            SessionSectionKind.PINNED -> PINNED
            SessionSectionKind.IN_PROGRESS -> IN_PROGRESS
            SessionSectionKind.RECENT,
            SessionSectionKind.DIRECTORY,
            SessionSectionKind.ACTION_ONLY,
            -> null
        }
    }
}

/**
 * Per-directory-group and per-section collapse overrides for the grouped
 * session list (web `SessionList.tsx` `collapseOverrides` + the two saved
 * section folds). Web keeps the groups in a plain in-memory `Map` that a
 * reload drops and the sections in `hapi.closed-sections.v1:<scope>`; Android
 * processes get killed constantly, so both persist (DataStore twin below),
 * keyed by the account's own scope (`hubKey`).
 */
interface SessionGroupCollapsePrefs {

    /** Collapse overrides for one hub: group key (`machineId::directory`) → collapsed. */
    fun overrides(hubKey: String): Flow<Map<String, Boolean>>

    /** Record one group's collapse choice (persisted; survives process death). */
    suspend fun setOverride(hubKey: String, groupKey: String, collapsed: Boolean)

    /**
     * The pinned / in-progress section folds of one hub
     * ([SessionSectionFold.storedKey] → collapsed). Empty = both sections
     * start open, which is where a fresh account begins.
     */
    fun sections(hubKey: String): Flow<Map<String, Boolean>>

    /** Record one section's fold — an opinion the operator made with no filter on. */
    suspend fun setSectionCollapsed(hubKey: String, section: SessionSectionFold, collapsed: Boolean)

    companion object {
        fun encode(overrides: Map<String, Boolean>): String =
            JsonObject(overrides.mapValues { (_, collapsed) -> JsonPrimitive(collapsed) }).toString()

        /** Non-object or non-boolean payloads degrade to the empty map (web reads nothing back). */
        fun decode(raw: String?): Map<String, Boolean> {
            if (raw == null) return emptyMap()
            val element = try {
                Json.parseToJsonElement(raw)
            } catch (_: Exception) {
                return emptyMap()
            }
            if (element !is JsonObject) return emptyMap()
            return element.entries.mapNotNull { (key, value) ->
                (value as? JsonPrimitive)?.booleanOrNull?.let { key to it }
            }.toMap()
        }
    }
}

/** In-memory implementation for tests and previews. */
class InMemorySessionGroupCollapsePrefs : SessionGroupCollapsePrefs {
    private val state = MutableStateFlow<Map<String, Boolean>>(emptyMap())
    private val sectionState = MutableStateFlow<Map<String, Boolean>>(emptyMap())

    override fun overrides(hubKey: String): Flow<Map<String, Boolean>> =
        state.map { it }

    override suspend fun setOverride(hubKey: String, groupKey: String, collapsed: Boolean) {
        state.value = state.value + (groupKey to collapsed)
    }

    override fun sections(hubKey: String): Flow<Map<String, Boolean>> = sectionState.map { it }

    override suspend fun setSectionCollapsed(hubKey: String, section: SessionSectionFold, collapsed: Boolean) {
        sectionState.value = sectionState.value + (section.storedKey to collapsed)
    }
}
