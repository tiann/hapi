package app.hapi.companion.feature.newsession

import app.hapi.protocol.catalog.ClaudeModels
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.wire.ClaudeModelSummary
import app.hapi.protocol.wire.CopilotModelSummary
import app.hapi.protocol.wire.DshModelSummary
import app.hapi.protocol.wire.GrokModelSummary
import app.hapi.protocol.wire.KimiModelSummary
import app.hapi.protocol.wire.PiModelSummary

/**
 * Pure per-flavor model/effort option builders for the create form — ports of
 * `web/src/components/NewSession/grokModels.ts`, the copilot/kimi/pi option
 * memos in `web/src/components/NewSession/index.tsx`,
 * `web/src/components/AssistantChat/piThinkingLevelOptions.ts`
 * (`shared/src/piThinkingLevel.ts`) and the agy label table
 * (`shared/src/models.ts` `AGY_MODEL_LABELS`). No state, no Android imports —
 * unit-testable from JVM.
 */
object FlavorModelOptions {

    // ------------------------------------------------------------------ agy --

    /** `AGY_MODEL_LABELS` (`shared/src/models.ts`); order = `AGY_MODEL_PRESETS`. */
    val AGY_MODEL_LABELS: Map<String, String> = linkedMapOf(
        "gemini-3.7-flash-high" to "Gemini 3.7 Flash (High)",
        "gemini-3.7-flash-medium" to "Gemini 3.7 Flash (Medium)",
        "gemini-3.7-flash-low" to "Gemini 3.7 Flash (Low)",
        "gemini-3.6-flash-high" to "Gemini 3.6 Flash (High)",
        "gemini-3.6-flash-medium" to "Gemini 3.6 Flash (Medium)",
        "gemini-3.6-flash-low" to "Gemini 3.6 Flash (Low)",
        "gemini-3.5-flash-medium" to "Gemini 3.5 Flash (Medium)",
        "gemini-3.5-flash-high" to "Gemini 3.5 Flash (High)",
        "gemini-3.5-flash-low" to "Gemini 3.5 Flash (Low)",
        "gemini-3.1-pro-low" to "Gemini 3.1 Pro (Low)",
        "gemini-3.1-pro-high" to "Gemini 3.1 Pro (High)",
        "claude-sonnet-4-6" to "Claude Sonnet 4.6 (Thinking)",
        "claude-opus-4-6-thinking" to "Claude Opus 4.6 (Thinking)",
        "gpt-oss-120b-medium" to "GPT-OSS 120B (Medium)",
    )

    /** `getAgyModelLabel` — human label for a known agy id, else null. */
    fun agyModelLabel(model: String): String? {
        val trimmed = model.trim()
        return if (trimmed.isEmpty()) null else AGY_MODEL_LABELS[trimmed]
    }

    // ----------------------------------------------------------------- grok --

    /** `GROK_EFFORT_OPTIONS` — static fallback before/without a catalog. */
    val GROK_EFFORTS: List<OptionItem> = listOf(
        OptionItem("auto", "Default"),
        OptionItem("low", "Low"),
        OptionItem("medium", "Medium"),
        OptionItem("high", "High"),
    )

    /** `buildGrokModelOptions` — Default row plus one row per discovered model. */
    fun grokModelOptions(models: List<GrokModelSummary>): List<OptionItem> =
        listOf(OptionItem("auto", "Default")) + models.map { OptionItem(it.modelId, it.name ?: it.modelId) }

    /**
     * `buildGrokEffortOptions` — efforts of the effective model (the selection,
     * or the machine's current model when Default). Models without advertised
     * efforts fall back to the static list.
     */
    fun grokEffortOptions(
        models: List<GrokModelSummary>,
        selectedModel: String,
        currentModelId: String?,
    ): List<OptionItem> {
        val effectiveModel = if (selectedModel == "auto") currentModelId else selectedModel
        val efforts = models.firstOrNull { it.modelId == effectiveModel }?.reasoningEfforts
        if (efforts.isNullOrEmpty()) {
            return GROK_EFFORTS
        }
        return listOf(OptionItem("auto", "Default")) +
            efforts.map { OptionItem(it.value, it.name ?: it.value) }
    }

    // --------------------------------------------------------------- copilot --

    /**
     * Copilot options (`index.tsx` memo): the sentinel `auto` row is labeled
     * "Auto" (not "Default") and any duplicate `auto` catalog row is dropped.
     */
    fun copilotModelOptions(models: List<CopilotModelSummary>): List<OptionItem> =
        listOf(OptionItem("auto", "Auto")) +
            models.filter { it.modelId != "auto" }
                .map { OptionItem(it.modelId, it.name ?: it.modelId) }

    // ------------------------------------------------------------------ kimi --

    /** `buildKimiModelOptions` — labels make the provider recognizable ("TheHive — GLM-5.3-flash"). */
    fun kimiModelOptions(models: List<KimiModelSummary>): List<OptionItem> =
        listOf(OptionItem("auto", "Default")) +
            models.map { model ->
                val label = if (model.provider != null) {
                    "${model.provider} — ${model.name ?: model.modelId}"
                } else {
                    model.name ?: model.modelId
                }
                OptionItem(model.modelId, label)
            }

    // --------------------------------------------------------------- claude --

    /**
     * Claude options (web NewSession `claudeModelOptions`, built by
     * `getClaudeLaunchModelOptions`). Until the hub's catalog answers — no
     * [catalogRevision] — the built-in list stands
     * ([NewSessionCatalogs.CLAUDE_MODELS]), with the selection as a row of
     * its own after Default when it is not one of the five (a remembered
     * catalog model on a hub without the catalog, or whose list could not be
     * read): the select shows the first row's label for a selection no row
     * has, so without that row the field would read "Default" while a create
     * went out with the model (web `withCurrentModelOption`). Then the catalog's rows replace
     * the aliases: each under its gateway's name, a row this machine cannot
     * use disabled with the hub's code. The selection stays even when the
     * list no longer has it, [notListedSuffix] saying so under its label, so
     * the form never silently moves it to another model.
     */
    fun claudeModelOptions(
        catalog: List<ClaudeModelSummary>,
        catalogRevision: Long?,
        selectedModel: String,
        notListedSuffix: String,
    ): List<OptionItem> {
        val selected = selectedModel.trim().takeIf { it.isNotEmpty() && it != "auto" && it != "default" }
        if (catalogRevision == null) {
            val builtIn = NewSessionCatalogs.CLAUDE_MODELS
            if (selected == null || builtIn.any { it.value == selected }) return builtIn
            return builtIn.take(1) + OptionItem(selected, modelNameOf(selected)) + builtIn.drop(1)
        }
        val rows = mutableListOf<OptionItem>()
        for (row in catalog) {
            val value = row.value.trim()
            if (value.isEmpty() || value == "auto" || value == "default" || rows.any { it.value == value }) continue
            val disabled = row.available == false
            rows += OptionItem(
                value,
                row.displayName ?: row.value,
                enabled = !disabled,
                group = row.sourceName,
                unavailableReason = if (disabled) row.unavailableReason else null,
            )
        }
        val options = mutableListOf(OptionItem("auto", "Default"))
        if (selected != null && rows.none { it.value == selected }) {
            // A saved model the list no longer offers (web `withCurrentModelOption`), named by its model, not the raw value.
            options += OptionItem(selected, modelNameOf(selected))
        }
        options += rows
        val isGone = selected != null && rows.none { it.value == selected }
        return options.map { option ->
            if (isGone && option.value == selected) option.copy(label = "${option.label} ($notListedSuffix)") else option
        }
    }

    /** How the picker names a selection: a catalog value (`src_xxxxxxxx:model`) by its model, an alias by its label. */
    private fun modelNameOf(value: String): String {
        val model = ModelCatalog.parseClaudeCatalogValue(value)?.second ?: value
        return ClaudeModels.label(model) ?: model
    }

    // ------------------------------------------------------------------ dsh --

    /**
     * DSH options (web NewSession `dsh` ModelSelector): a Default (`auto`)
     * row plus one row per discovered model — ids are opaque ACP
     * config-option values (`["provider","model"]` tuples flattened
     * server-side) sent back verbatim; labels from `name`, else the raw id.
     * A list the hub's catalog answered ([catalogRevision] present) also
     * says which gateway each model lives on and which this machine cannot
     * use: those rows sit under their gateway's name and are disabled, with
     * the hub's code of why.
     *
     * Without a catalog to list — the machine's list could not be read, or a
     * hub without the catalog — a selection no row has (a remembered pair;
     * [selectedModel]) is a row of its own after Default, named by its model:
     * the select shows the first row's label for a selection no row has, so
     * without that row the field would read "Default" while a create went out
     * with the pair (web `withCurrentModelOption`; the Claude list does the
     * same).
     */
    fun dshModelOptions(
        models: List<DshModelSummary>,
        catalogRevision: Long? = null,
        selectedModel: String = "auto",
    ): List<OptionItem> {
        val rows = models.map { row ->
            val fromCatalog = catalogRevision != null
            val disabled = fromCatalog && row.available == false
            OptionItem(
                row.modelId,
                row.name ?: row.modelId,
                enabled = !disabled,
                group = if (fromCatalog) row.sourceName else null,
                unavailableReason = if (disabled) row.unavailableReason else null,
            )
        }
        val selected = selectedModel.trim().takeIf { it.isNotEmpty() && it != "auto" }
        val remembered = selected?.takeUnless { picked -> rows.any { it.value == picked } }
        if (catalogRevision != null || remembered == null) return listOf(OptionItem("auto", "Default")) + rows
        return listOf(
            OptionItem("auto", "Default"),
            OptionItem(remembered, ModelCatalog.parseDshModelValue(remembered)?.second ?: remembered),
        ) + rows
    }

    // ------------------------------------------------------------------- pi --

    /** `PI_THINKING_LEVELS` (`shared/src/piThinkingLevel.ts`). */
    val PI_THINKING_LEVELS: List<String> = listOf(
        "off", "minimal", "low", "medium", "high", "xhigh", "max",
    )

    private val PI_THINKING_LEVEL_LABELS: Map<String, String> = mapOf(
        "off" to "Off",
        "minimal" to "Minimal",
        "low" to "Low",
        "medium" to "Medium",
        "high" to "High",
        "xhigh" to "XHigh",
        "max" to "Max",
    )

    /**
     * `isThinkingLevelSupported` — a level mapped to null in the model's
     * thinkingLevelMap is unsupported; `xhigh`/`max` additionally require an
     * explicit non-null map entry.
     */
    fun isThinkingLevelSupported(level: String, map: Map<String, String?>?): Boolean {
        if (level == "xhigh" || level == "max") {
            if (map == null || !map.containsKey(level)) return false
            return map[level] != null
        }
        if (map == null || !map.containsKey(level)) return true
        return map[level] != null
    }

    /** `normalizePiThinkingLevel` — empty/default/auto mean "let Pi decide" (null). */
    fun normalizePiThinkingLevel(level: String?): String? {
        val trimmed = level?.trim()?.lowercase() ?: return null
        if (trimmed.isEmpty() || trimmed == "default" || trimmed == "auto") return null
        return trimmed
    }

    private fun piThinkingLevelLabel(level: String): String =
        PI_THINKING_LEVEL_LABELS[level]
            ?: level.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }

    /**
     * `getPiThinkingLevelOptions` — standard levels filtered by the model's
     * thinkingLevelMap, with a non-standard current level kept selectable first.
     */
    fun piThinkingLevelOptions(
        currentLevel: String?,
        thinkingLevelMap: Map<String, String?>?,
    ): List<OptionItem> {
        val normalizedCurrent = normalizePiThinkingLevel(currentLevel)
        val options = mutableListOf<OptionItem>()
        if (
            normalizedCurrent != null &&
            normalizedCurrent !in PI_THINKING_LEVELS &&
            isThinkingLevelSupported(normalizedCurrent, thinkingLevelMap)
        ) {
            options.add(OptionItem(normalizedCurrent, piThinkingLevelLabel(normalizedCurrent)))
        }
        options += PI_THINKING_LEVELS
            .filter { isThinkingLevelSupported(it, thinkingLevelMap) }
            .map { OptionItem(it, PI_THINKING_LEVEL_LABELS.getValue(it)) }
        return options
    }

    /**
     * Pi options (`index.tsx` memo): values are provider-qualified
     * (`provider/modelId`) so two providers sharing a modelId stay distinct.
     * Web groups rows under provider optgroups; the dropdown flattens them.
     */
    fun piModelOptions(models: List<PiModelSummary>): List<OptionItem> =
        listOf(OptionItem("auto", "Default")) +
            models.map { model ->
                OptionItem(
                    "${model.provider.ifEmpty { "unknown" }}/${model.modelId}",
                    model.name ?: model.modelId,
                )
            }

    /**
     * Resolve the form's pi selection (`auto`, `provider/modelId` or a bare
     * legacy id) onto a catalog row — `piSelectedModel` (`index.tsx` memo).
     */
    fun resolvePiSelectedModel(models: List<PiModelSummary>, model: String): PiModelSummary? {
        if (model == "auto") return null
        val slash = model.indexOf('/')
        if (slash > 0) {
            val provider = model.substring(0, slash)
            val modelId = model.substring(slash + 1)
            return models.firstOrNull { it.provider == provider && it.modelId == modelId }
        }
        return models.firstOrNull { it.modelId == model }
    }

    // -------------------------------------------------------------- opencode --

    /**
     * Static opencode reasoning-effort fallback (web
     * `CODEX_REASONING_EFFORT_OPTIONS` minus `xhigh`; opencode models do not
     * offer it while codex does).
     */
    val OPENCODE_REASONING_EFFORTS: List<OptionItem> = listOf(
        OptionItem("default", "Default"),
        OptionItem("low", "Low"),
        OptionItem("medium", "Medium"),
        OptionItem("high", "High"),
        OptionItem("max", "Max"),
    )

    /**
     * `isOpencodeReasoningEffortValid` (`types.ts`). [dynamicVariants] is the
     * selected model's real variant list when the catalog is loaded (empty =
     * model has none), or null when the static fallback applies.
     */
    fun isOpencodeReasoningEffortValid(effort: String, dynamicVariants: List<String>?): Boolean {
        if (effort == "default") return true
        val allowed = dynamicVariants
            ?: OPENCODE_REASONING_EFFORTS.map { it.value }
        return effort in allowed
    }
}
