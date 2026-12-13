package app.hapi.companion.feature.settings

import app.hapi.companion.feature.files.DirectorySort
import app.hapi.companion.feature.files.DirectorySortDirection
import app.hapi.companion.feature.files.DirectorySortField
import app.hapi.companion.ui.theme.ThemeColor
import app.hapi.companion.ui.theme.ThemeColorAppearance
import app.hapi.companion.ui.theme.ThemeColorKey
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/** Codecs for structured v1 localStorage values and migrations; independent of preference stores. */
internal object SettingsBackupValueCodecs {
    fun themeColors(colors: Map<ThemeColorAppearance, Map<ThemeColorKey, ThemeColor>>): String = buildJsonObject {
        for ((appearance, group) in colors) {
            put(appearance.storageKey, buildJsonObject {
                for ((key, color) in group) put(key.storageKey, color.hex)
            })
        }
    }.toString()

    fun themeColors(raw: String?): Map<ThemeColorAppearance, Map<ThemeColorKey, ThemeColor>> {
        val obj = raw?.asSettingsObject() ?: return emptyMap()
        return buildMap {
            for (appearance in ThemeColorAppearance.entries) {
                val group = obj[appearance.storageKey] as? JsonObject ?: continue
                val colors = buildMap {
                    for (key in ThemeColorKey.entries) {
                        group.string(key.storageKey)?.let(ThemeColor::parse)?.let { put(key, it) }
                    }
                }
                if (colors.isNotEmpty()) put(appearance, colors)
            }
        }
    }

    fun directorySort(sort: DirectorySort): String = buildJsonObject {
        put("field", sort.field.storageKey)
        put("direction", sort.direction.storageKey)
    }.toString()

    fun directorySort(raw: String?): DirectorySort {
        val obj = raw?.asSettingsObject() ?: return DirectorySort.DEFAULT
        val field = DirectorySortField.fromStorageKey(obj.string("field")) ?: return DirectorySort.DEFAULT
        val direction = DirectorySortDirection.fromStorageKey(obj.string("direction")) ?: return DirectorySort.DEFAULT
        return DirectorySort(field, direction)
    }

    /** Modern mode wins. Legacy terminal detail preceded the separate grouping preference. */
    fun toolCardMode(modern: String?, grouped: String?, terminal: String?): ToolCardDisplayMode =
        ToolCardDisplayMode.entries.firstOrNull { it.storageKey == modern } ?: when {
            grouped == "grouped" -> ToolCardDisplayMode.GROUPED
            terminal == "detailed" -> ToolCardDisplayMode.DETAILED
            grouped == "classified" -> ToolCardDisplayMode.COMPACT
            else -> ToolCardDisplayMode.GROUPED
        }

    fun customSurfaceColor(raw: String): String? = raw.takeIf { it.startsWith("custom:") }
        ?.removePrefix("custom:")?.let(ThemeColor::parse)?.let { "custom:${it.hex}" }

    private val toolbarGroups = listOf("left", "right", "hidden")
    private val nativeToolbarItems = ComposerToolbarItemId.entries.map { it.storageKey }.toSet()

    /**
     * Web-only toolbar items, kept opaque in the residual. `expand` left this
     * set in P6i, `terminal` in P6l and `model` / `fast` / `effort` /
     * `voiceMic` in P6r: the client has those buttons now, so the items are
     * native and ride in the layout itself (`ComposerToolbarItemId`), which
     * also means a Web layout with them in it imports without losing them —
     * and without the residual writing a second copy of the item next to the
     * native one. `switch` (terminal→remote) is the one the client still has
     * no button for, so it alone stays a residual.
     */
    private val webOnlyToolbarItems = setOf("switch")

    private fun toolbarItems(obj: JsonObject, group: String): List<String> = (obj[group] as? JsonArray).orEmpty()
        .mapNotNull { item -> (item as? JsonPrimitive)?.takeIf { it.isString }?.content }

    private fun toolbarObject(raw: String): JsonObject? {
        val obj = raw.asSettingsObject() ?: return null
        val seen = mutableSetOf<String>()
        return buildJsonObject {
            put("mode", ComposerToolbarLayoutMode.fromStorageKey(obj.string("mode")).storageKey)
            for (group in toolbarGroups) {
                val items = toolbarItems(obj, group).filter { (it in nativeToolbarItems || it in webOnlyToolbarItems) && seen.add(it) }
                put(group, JsonArray(items.map(::JsonPrimitive)))
            }
        }
    }

    fun toolbarResidual(raw: String): String? = toolbarObject(raw)
        ?.takeIf { obj -> toolbarGroups.any { group -> toolbarItems(obj, group).any { it in webOnlyToolbarItems } } }
        ?.toString()

    fun decodeToolbar(raw: String?): ComposerToolbarLayout =
        ComposerToolbarLayout.decodeJson(raw?.let(::toolbarObject)?.toString())

    fun encodeToolbar(layout: ComposerToolbarLayout, residual: String?): String? {
        val previous = residual?.let(::toolbarObject)
        if (previous == null) return layout.takeUnless { it == ComposerToolbarLayout.DEFAULT }?.encodeJson()
        val native = listOf(layout.left, layout.right, layout.hidden)
        return buildJsonObject {
            put("mode", layout.mode.storageKey)
            for ((index, group) in toolbarGroups.withIndex()) {
                val pending = native[index].iterator()
                val merged = buildList {
                    for (item in toolbarItems(previous, group)) {
                        if (item in webOnlyToolbarItems) add(item)
                        else if (pending.hasNext()) add(pending.next().storageKey)
                    }
                    while (pending.hasNext()) add(pending.next().storageKey)
                }
                put(group, JsonArray(merged.map(::JsonPrimitive)))
            }
        }.toString()
    }

    private const val MAX_VOICE_IDENTITY = 8_000
    private const val MAX_VOICE_CHARACTER = 16_000
    private const val MAX_LEGACY_SYSTEM_PROMPT = 48_000

    fun applyVoicePersonality(current: VoiceSettings, raw: String?): VoiceSettings {
        val obj = raw?.asSettingsObject() ?: JsonObject(emptyMap())
        val identity = obj.string("identity").orEmpty()
        var character = obj.string("character").orEmpty()
        if (character.isBlank()) character = obj.string("customPrompt")?.trim().orEmpty()
        if (identity.isBlank() && character.isBlank()) {
            val legacy = obj.string("systemPrompt").orEmpty()
            // As on the Web, a note becomes character text; a platform monolith does not.
            if (legacy.isNotBlank() && !legacy.contains("# CRITICAL RULE")) character = legacy
        }
        return current.copy(
            preset = VoicePersonalityPreset.fromStorageKey(obj.string("preset")),
            responseLength = VoiceResponseLength.fromStorageKey(obj.string("responseLength")),
            identity = identity.take(MAX_VOICE_IDENTITY),
            character = character.take(MAX_VOICE_CHARACTER),
        )
    }

    /** Native controls do not edit provider tuning or the old Web full-prompt override. */
    fun voicePersonalityResidual(raw: String): String? {
        val obj = raw.asSettingsObject() ?: return null
        val residual = buildJsonObject {
            obj.string("systemPrompt")?.takeIf {
                val trimmed = it.trim()
                !trimmed.startsWith("# CRITICAL RULE") && trimmed.contains("# CRITICAL RULE")
            }?.let { put("systemPrompt", it.take(MAX_LEGACY_SYSTEM_PROMPT)) }
            (obj["elevenLabs"] as? JsonObject)?.let { source ->
                val normalized = buildJsonObject {
                    fun number(key: String, alternate: String = key, lower: Double = 0.0, upper: Double = 1.0) {
                        val n = ((source[key] ?: source[alternate]) as? JsonPrimitive)?.doubleOrNull
                        if (n != null && n.isFinite()) put(key, n.coerceIn(lower, upper))
                    }
                    number("stability")
                    number("similarity_boost", "similarityBoost")
                    number("style")
                    number("speed", lower = 0.7, upper = 1.2)
                    val boost = (source["use_speaker_boost"] ?: source["useSpeakerBoost"]) as? JsonPrimitive
                    boost?.takeUnless { it.isString }?.booleanOrNull?.let { put("use_speaker_boost", it) }
                }
                if (normalized.isNotEmpty()) put("elevenLabs", normalized)
            }
            (obj["gemini"] as? JsonObject)?.let { source ->
                val affective = (source["affective_dialog"] ?: source["affectiveDialog"]) as? JsonPrimitive
                affective?.takeUnless { it.isString }?.booleanOrNull?.let {
                    put("gemini", buildJsonObject { put("affective_dialog", it) })
                }
            }
        }
        return residual.takeIf { it.isNotEmpty() }?.toString()
    }

    fun encodeVoicePersonality(voice: VoiceSettings, residual: String?): String? {
        val extras = residual?.asSettingsObject().orEmpty()
        val defaults = VoiceSettings()
        if (extras.isEmpty() && voice.preset == defaults.preset && voice.responseLength == defaults.responseLength &&
            voice.identity == defaults.identity && voice.character == defaults.character
        ) return null
        return buildJsonObject {
            extras.forEach { (key, value) -> put(key, value) }
            put("preset", voice.preset.storageKey)
            put("responseLength", voice.responseLength.storageKey)
            put("identity", voice.identity.take(MAX_VOICE_IDENTITY))
            put("character", voice.character.take(MAX_VOICE_CHARACTER))
        }.toString()
    }
}
