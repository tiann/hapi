package app.hapi.protocol.catalog

import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.DshModelSummary
import app.hapi.protocol.wire.HapiJson
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive

/**
 * Static model / effort catalogs — data port of `shared/src/models.ts`
 * (`CLAUDE_MODEL_LABELS`) and `shared/src/effort.ts` (`CLAUDE_EFFORT_LABELS`),
 * plus the composer option-list builders from
 * `web/src/components/AssistantChat/claudeModelOptions.ts` /
 * `claudeEffortOptions.ts`. Codex-family model lists are NOT static — they
 * come from `GET /api/sessions/:id/codex-models` per session.
 */
object ClaudeModels {
    /** `CLAUDE_MODEL_LABELS` — declaration order preserved (picker order). */
    val LABELS: Map<String, String> = linkedMapOf(
        "opus" to "Opus",
        "fable" to "Fable",
        "sonnet" to "Sonnet",
        "haiku" to "Haiku",
    )

    /** `CLAUDE_MODEL_PRESETS`. */
    val PRESETS: List<String> = LABELS.keys.toList()

    /** `getClaudeModelLabel`: trimmed lookup; unknown/blank → null. */
    fun label(model: String?): String? {
        val trimmed = model?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return LABELS[trimmed]
    }
}

object ClaudeEfforts {
    /** `CLAUDE_EFFORT_LABELS` — ascending order preserved. */
    val LABELS: Map<String, String> = linkedMapOf(
        "low" to "Low",
        "medium" to "Medium",
        "high" to "High",
        "xhigh" to "XHigh",
        "max" to "Max",
    )

    /** `CLAUDE_EFFORT_LEVELS`. */
    val LEVELS: List<String> = LABELS.keys.toList()
}

/**
 * One picker row: `value == null` means "clear back to the agent default"
 * (wire `model: null` / `effort: null`). The other fields are set by the
 * lists the hub's model catalog answers (Claude and dsh); a static list
 * leaves them at their defaults.
 */
data class CatalogOption(
    val value: String?,
    val label: String,
    /** The gateway the model lives on: rows of one gateway sit under its name. */
    val group: String? = null,
    /** `false` for a model this machine cannot use — shown, greyed out, not pickable, [unavailableReason] saying why. */
    val enabled: Boolean = true,
    /** The hub's code of why the row is not [enabled]; null while it is. The page puts it in words. */
    val unavailableReason: String? = null,
    /** The model the session is on right now: at most one row of a list has it. */
    val isCurrent: Boolean = false,
    /** The hub's id of [group]'s gateway, when the catalog listed the row. */
    val sourceId: String? = null,
)

object ModelCatalog {
    /**
     * `normalizeClaudeComposerModel`: `auto`/`default`/blank collapse to null
     * (the Default row).
     */
    fun normalizeClaudeModel(model: String?): String? {
        val trimmed = model?.trim()
        if (trimmed.isNullOrEmpty() || trimmed == "auto" || trimmed == "default") return null
        return trimmed
    }

    /**
     * `getClaudeComposerModelOptions`: Default first, then a synthetic row for
     * a current model outside the preset list, then the presets.
     */
    fun claudeModelOptions(currentModel: String?): List<CatalogOption> {
        val normalized = normalizeClaudeModel(currentModel)
        val options = mutableListOf(CatalogOption(value = null, label = "Default"))
        if (normalized != null && normalized !in ClaudeModels.PRESETS) {
            options += CatalogOption(normalized, ClaudeModels.label(normalized) ?: normalized)
        }
        ClaudeModels.PRESETS.forEach { preset ->
            options += CatalogOption(preset, ClaudeModels.label(preset) ?: preset)
        }
        return options
    }

    /**
     * `parseDshModelValue`: a DSH picker value is a JSON-encoded
     * `["route","model"]` pair; null for anything else.
     */
    fun parseDshModelValue(value: String): Pair<String, String>? {
        val parsed = try {
            HapiJson.parseToJsonElement(value)
        } catch (_: Exception) {
            return null
        } as? JsonArray ?: return null
        if (parsed.size != 2) return null
        val route = (parsed[0] as? JsonPrimitive)?.takeIf { it.isString }?.content
        val model = (parsed[1] as? JsonPrimitive)?.takeIf { it.isString }?.content
        return if (route.isNullOrEmpty() || model.isNullOrEmpty()) null else route to model
    }

    /**
     * `buildDshCatalogPickerOptions` (web `modelOptions.ts`): the rows of a
     * DSH session's model picker, or null for an empty list (the section
     * stays hidden, as the web builds none). A list the runner answered
     * itself is Default and the flat rows. One the hub's catalog answered
     * keeps the hub's gateway order with each row under its gateway, greys
     * out a row the machine cannot reach with the hub's code, and marks the
     * session's row — one row, never more:
     *
     * - the row whose value is the session's model comes first: a switch made
     *   since the list was read (the app reads it once per screen) lands
     *   there, as does a switch back to Default, and so do two rows the hub
     *   marked alike (same-named models on two routes of the machine's own);
     * - else the hub's own mark, when it gave one (a session-scoped list knows
     *   the session: the stored value may be under a route the list no longer
     *   uses);
     * - else found by the session's gateway ([currentSourceId]) and the model
     *   of its stored tuple;
     * - else a row of its own under Default.
     */
    fun dshModelOptions(
        models: List<DshModelSummary>,
        catalogRevision: Long?,
        currentModel: String?,
        currentSourceId: String? = null,
    ): List<CatalogOption>? {
        if (models.isEmpty()) return null
        if (catalogRevision == null) {
            return listOf(CatalogOption(null, "Default")) +
                models.map { CatalogOption(it.modelId, it.name ?: it.modelId) }
        }
        val options = mutableListOf(CatalogOption(null, "Default"))
        options += models.map { row ->
            val disabled = row.available == false
            CatalogOption(
                value = row.modelId,
                label = row.name ?: row.modelId,
                group = row.sourceName,
                enabled = !disabled,
                unavailableReason = if (disabled) row.unavailableReason else null,
                isCurrent = row.isCurrent == true,
                sourceId = row.sourceId,
            )
        }
        // The session's own value names a row — Default when it is on no model: that row is the session's, whatever
        // the hub marked when it answered.
        val normalized = normalizeClaudeModel(currentModel)
        val named = if (normalized == null) 0 else options.indexOfFirst { it.value == normalized }
        if (named >= 0) {
            return options.mapIndexed { index, option -> option.copy(isCurrent = index == named) }
        }
        if (!options.any { it.isCurrent }) {
            val parsed = parseDshModelValue(normalized!!)
            var index = -1
            if (currentSourceId != null) {
                index = options.indexOfFirst { option ->
                    parsed != null && option.sourceId == currentSourceId && option.value != null &&
                        parseDshModelValue(option.value!!)?.second == parsed.second
                }
            }
            if (index >= 0) {
                options[index] = options[index].copy(isCurrent = true)
            } else {
                options.add(
                    1,
                    CatalogOption(normalized, parsed?.second ?: normalized, sourceId = currentSourceId, isCurrent = true),
                )
            }
        }
        return options
    }

    /** `claudeCatalogValue`: what the Claude picker hands back for a catalog model — the gateway's id, a colon, the model string. */
    fun claudeCatalogValue(sourceId: String, model: String): String = "$sourceId:$model"

    /**
     * `parseClaudeCatalogValue`: `src_`, eight lowercase letters or digits, a
     * colon and a non-empty model string; null for any other value (an
     * alias, a bare model id).
     */
    fun parseClaudeCatalogValue(value: String): Pair<String, String>? {
        if (value.length <= CLAUDE_SOURCE_ID_LENGTH || !value.startsWith("src_") || value[CLAUDE_SOURCE_ID_LENGTH] != ':') return null
        val sourceId = value.substring(0, CLAUDE_SOURCE_ID_LENGTH)
        if (sourceId.substring(4).any { it !in 'a'..'z' && it !in '0'..'9' }) return null
        val model = value.substring(CLAUDE_SOURCE_ID_LENGTH + 1)
        return if (model.isEmpty()) null else sourceId to model
    }

    private const val CLAUDE_SOURCE_ID_LENGTH = 12

    /** `stripClaude1mSuffix`: Claude Code's `[1m]` suffix marks the 1M-context request; the gateway knows the model without it. */
    fun stripClaude1mSuffix(model: String): String =
        if (model.endsWith("[1m]", ignoreCase = true)) model.substring(0, model.length - 4) else model

    /**
     * `buildClaudeCatalogPickerOptions` (web `modelOptions.ts`, without its
     * "Show more models…" row — the app has no catalog dialog): the rows of
     * a Claude session's model picker. Until the hub's catalog answers — no
     * [catalogRevision], or no rows — the built-in list stands as it is
     * ([claudeModelOptions]). Then the catalog's rows replace the aliases,
     * each under its gateway's name, a row this machine cannot reach greyed
     * out with the hub's code, "Default" named after the model the machine's
     * own gateway starts on.
     *
     * The session's row is marked once. This panel always knows the session,
     * while the list it is given is the machine's, which the hub answers
     * without a session to compare with — so the session's own value decides
     * first, as the web's `findMatchingClaudeCatalogIndex` finds it: by
     * value, by the session's gateway and the model of the value, by the
     * `[1m]`-less model, by any gateway's row of that model. A session whose
     * model no row has — an alias, a model just unticked — keeps a row of
     * its own under Default, still selectable; the web does the same when the
     * hub marked nothing.
     */
    fun claudeCatalogModelOptions(
        models: List<ClaudeModelSummary>,
        catalogRevision: Long?,
        currentModel: String?,
        currentSourceId: String? = null,
    ): List<CatalogOption> {
        if (catalogRevision == null || models.isEmpty()) return claudeModelOptions(currentModel)
        val defaultRow = models.firstOrNull { it.value == "default" }
        val options = mutableListOf(CatalogOption(null, defaultRow?.displayName ?: "Default"))
        options += models.filter { it.value != "default" }.map { row ->
            val disabled = row.available == false
            CatalogOption(
                value = row.value,
                label = row.displayName ?: row.value,
                group = row.sourceName,
                enabled = !disabled,
                unavailableReason = if (disabled) row.unavailableReason else null,
                sourceId = row.sourceId,
            )
        }
        val normalized = normalizeClaudeModel(currentModel)
        val marked = if (normalized == null) {
            0
        } else {
            val index = findMatchingClaudeCatalogIndex(options, normalized, currentSourceId)
            if (index >= 0) {
                index
            } else {
                val parsed = parseClaudeCatalogValue(normalized)
                val rawModel = parsed?.second ?: normalized
                val value = if (parsed != null || currentSourceId == null) normalized else claudeCatalogValue(currentSourceId, normalized)
                options.add(1, CatalogOption(value, ClaudeModels.label(rawModel) ?: rawModel, sourceId = currentSourceId))
                1
            }
        }
        return options.mapIndexed { index, option -> if (index == marked) option.copy(isCurrent = true) else option }
    }

    /** `findMatchingClaudeCatalogIndex`: see [claudeCatalogModelOptions]. */
    private fun findMatchingClaudeCatalogIndex(
        options: List<CatalogOption>,
        normalizedCurrent: String,
        currentSourceId: String?,
    ): Int {
        val exact = options.indexOfFirst { it.value == normalizedCurrent }
        if (exact >= 0) return exact
        fun modelOf(option: CatalogOption): String? = option.value?.let { parseClaudeCatalogValue(it)?.second }
        if (currentSourceId != null) {
            val byQualified = options.indexOfFirst { it.value == claudeCatalogValue(currentSourceId, normalizedCurrent) }
            if (byQualified >= 0) return byQualified
            val bySourceModel = options.indexOfFirst {
                it.sourceId == currentSourceId && modelOf(it) == normalizedCurrent
            }
            if (bySourceModel >= 0) return bySourceModel
            val strippedCurrent = stripClaude1mSuffix(normalizedCurrent)
            val bySourceStripped = options.indexOfFirst {
                it.sourceId == currentSourceId && modelOf(it)?.let(::stripClaude1mSuffix) == strippedCurrent
            }
            if (bySourceStripped >= 0) return bySourceStripped
        }
        val byModel = options.indexOfFirst { modelOf(it) == normalizedCurrent }
        if (byModel >= 0) return byModel
        val strippedCurrent = stripClaude1mSuffix(normalizedCurrent)
        return options.indexOfFirst { modelOf(it)?.let(::stripClaude1mSuffix) == strippedCurrent }
    }

    /**
     * Web `sessionModelName`: the model a stored session value names, without
     * what only says where it runs — dsh stores its model as its own (route,
     * model) pair, and a Claude session sits on a catalog value (`src_…:model`)
     * until its process claims it.
     */
    fun sessionModelName(model: String): String =
        parseDshModelValue(model)?.second ?: parseClaudeCatalogValue(model)?.second ?: model

    /** `normalizeClaudeComposerEffort`: lowercased; `auto`/`default`/blank → null. */
    fun normalizeClaudeEffort(effort: String?): String? {
        val trimmed = effort?.trim()?.lowercase()
        if (trimmed.isNullOrEmpty() || trimmed == "auto" || trimmed == "default") return null
        return trimmed
    }

    /** `getClaudeComposerEffortOptions`: Auto first, synthetic current, then levels. */
    fun claudeEffortOptions(currentEffort: String?): List<CatalogOption> {
        val normalized = normalizeClaudeEffort(currentEffort)
        val options = mutableListOf(CatalogOption(value = null, label = "Auto"))
        if (normalized != null && normalized !in ClaudeEfforts.LEVELS) {
            options += CatalogOption(
                normalized,
                ClaudeEfforts.LABELS[normalized]
                    ?: normalized.replaceFirstChar { it.uppercaseChar() },
            )
        }
        ClaudeEfforts.LEVELS.forEach { level ->
            options += CatalogOption(level, ClaudeEfforts.LABELS.getValue(level))
        }
        return options
    }
}
