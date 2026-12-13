package app.hapi.companion.feature.chat

import app.hapi.companion.feature.newsession.CursorModels
import app.hapi.companion.feature.newsession.FlavorModelOptions
import app.hapi.protocol.catalog.CatalogOption
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.wire.CodexModelSummary
import app.hapi.protocol.wire.GrokReasoningEffortOption
import app.hapi.protocol.wire.OpencodeReasoningEffortOption
import app.hapi.protocol.wire.PiModelSummary
import app.hapi.protocol.wire.PiSelectedModelRef

/**
 * Pure per-flavor section logic for the session config sheet —
 * ports of `web/src/components/AssistantChat/codexFastMode.ts`,
 * `codexReasoningEffortOptions.ts`, the Pi/grok option branches of
 * `HappyComposer.tsx` + `SessionChat.tsx`, and the cursor variant rows of
 * `cursorModelOptions.ts` / `sessionChatCursorModel.ts`. No state, no
 * Android imports — the flavor→section decision table is unit-testable
 * from JVM.
 *
 * Section visibility (web truth, composer gating):
 * - claude: effort presets (already in [ModelCatalog]);
 * - codex: reasoning effort (dynamic when the model advertises efforts,
 *   presets otherwise) + fast mode (service tier) when the active model
 *   advertises a fast tier;
 * - opencode: reasoning effort only while the dynamic RPC list is non-empty;
 * - grok: effort only while the dynamic RPC list is non-empty;
 * - dsh: reasoning effort always (fixed off/low/high/max presets — the
 *   agent's `reasoning_effort` config option advertises a fixed value set,
 *   '' meaning "Provider default");
 * - hermes: reasoning effort always (the same option with the fuller fixed
 *   none…ultra preset set, 'default' meaning "Provider default");
 * - pi: model rows from the session's own catalog (one heading per
 *   provider, which the pick is sent with) plus thinking levels only while
 *   the selected model is resolved and `reasoning != false`;
 * - cursor: variant rows (exact wire ids) while the current base has >1
 *   variants.
 */
object SessionConfigSections {

    // -------------------------------------------------------- fast mode --

    private val FAST_TIER_ID = Regex("fast", RegexOption.IGNORE_CASE)

    /** `isFastTierId` — tier ids containing `fast` (case-insensitive). */
    private fun isFastTierId(tierId: String): Boolean = FAST_TIER_ID.containsMatchIn(tierId.trim())

    /**
     * `findActiveModel` — the session's catalog row: exact id match, else the
     * default row; a null/blank session model means "auto" (default active).
     */
    fun activeCodexModel(sessionModel: String?, models: List<CodexModelSummary>): CodexModelSummary? {
        val normalized = sessionModel?.trim()?.lowercase()
        if (!normalized.isNullOrEmpty()) {
            return models.firstOrNull { it.id.trim().lowercase() == normalized }
        }
        return models.firstOrNull { it.isDefault }
    }

    /**
     * `codexModelAdvertisesFastTier` — false on an empty/unloaded catalog so
     * the section stays hidden until there is an authoritative answer.
     */
    fun advertisesFastTier(sessionModel: String?, models: List<CodexModelSummary>?): Boolean {
        if (models.isNullOrEmpty()) return false
        val active = activeCodexModel(sessionModel, models) ?: return false
        return active.serviceTiers.orEmpty().any(::isFastTierId)
    }

    /** `isFastServiceTier` — `/^(fast|priority)$/i`. */
    fun isFastServiceTier(serviceTier: String?): Boolean =
        Regex("^(fast|priority)$", RegexOption.IGNORE_CASE).matches(serviceTier?.trim() ?: "")

    /**
     * `getDisplayedCodexServiceTier` — a persisted null tier (no override)
     * still needs a visible selection: render it as `standard` without
     * changing what a future post sends.
     */
    fun displayedServiceTier(serviceTier: String?): String = if (isFastServiceTier(serviceTier)) "fast" else "standard"

    // --------------------------------------------------- reasoning effort --

    private val CODEX_EFFORT_PRESETS = listOf("low", "medium", "high", "xhigh")
    private val CODEX_EFFORT_LABELS = mapOf(
        "low" to "Low",
        "medium" to "Medium",
        "high" to "High",
        "xhigh" to "XHigh",
        "max" to "Max",
        "ultra" to "Ultra",
    )

    /**
     * `DSH_REASONING_EFFORT_PRESETS` — the agent's single session-wide
     * `reasoning_effort` config option (category thought_level) advertises
     * a fixed value set: off/low/high/max plus `''` meaning "Provider
     * default", which the composer maps onto the null Default entry.
     */
    private val DSH_EFFORT_PRESETS = listOf("off", "low", "high", "max")

    /**
     * `HERMES_REASONING_EFFORT_PRESETS` — hermes exposes the same option
     * with the fuller fixed value set none/minimal/low/medium/high/xhigh/
     * max/ultra plus `'default'` meaning "reset to the provider default";
     * dsh's `off` level corresponds to hermes's `none`, so it labels as
     * "Off" too.
     */
    private val HERMES_EFFORT_PRESETS = listOf("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
    private val HERMES_EFFORT_LABELS = mapOf(
        "none" to "Off",
        "minimal" to "Minimal",
        "low" to "Low",
        "medium" to "Medium",
        "high" to "High",
        "xhigh" to "XHigh",
        "max" to "Max",
        "ultra" to "Ultra",
    )

    /** `normalizeCodexComposerReasoningEffort` — blank/`default` → null. */
    fun normalizeCodexReasoningEffort(effort: String?): String? {
        val trimmed = effort?.trim()?.lowercase()
        if (trimmed.isNullOrEmpty() || trimmed == "default") return null
        return trimmed
    }

    /** Which way a keyboard shortcut moves the reasoning effort (web's `cycle` / `increase` / `decrease`). */
    enum class EffortStep { CYCLE, DECREASE, INCREASE }

    /**
     * `getNextEffortOption` (`HappyComposer.tsx`) — the level one effort
     * shortcut lands on, out of the ladder it is handed.
     *
     * Cycling walks the rows as they are drawn (`Default` included, when the
     * list has one); increasing and decreasing walk only the concrete levels,
     * so the shortcut can never land on "no choice". An effort the ladder does
     * not name counts as "before the first row": cycling goes to the first,
     * decreasing to the lowest, increasing to the highest — the explicit limit
     * in the requested direction, which is what the web does for a provider
     * that does not report its default level.
     *
     * @return the row to apply, or null when the ladder is too short to move in
     *   (one level, or none) — the caller then sends nothing.
     */
    fun nextEffortOption(
        options: List<CatalogOption>,
        current: String?,
        step: EffortStep,
        includeDefaultRow: Boolean,
    ): CatalogOption? {
        // Codex cycles concrete levels only (web filters its list before asking);
        // for every other flavor "Default" is a real stop on the way round.
        val levels = if (step == EffortStep.CYCLE && includeDefaultRow) options else options.filter { it.value != null }
        if (levels.size < 2) return null
        val currentIndex = levels.indexOfFirst { it.value == current }
        if (step == EffortStep.CYCLE) return levels[(currentIndex + 1) % levels.size]
        if (currentIndex < 0) return if (step == EffortStep.DECREASE) levels.first() else levels.last()
        val next = if (step == EffortStep.DECREASE) currentIndex - 1 else currentIndex + 1
        return levels.getOrNull(next) ?: levels[currentIndex]
    }

    /**
     * The level an effort shortcut applies to this session — the sheer reason
     * the shortcut exists (P6x D).
     *
     * The ladder is **the session sheet's own rows** (`effortOptions`), which
     * the flavors above build from their real preset sets: codex's
     * low, medium, high, xhigh (or the active model's advertised list), dsh's
     * off/low/high/max with **no medium**, hermes's eight. That is why the
     * shortcut can no longer walk a hardcoded four-level list: `max` is not a
     * codex level, `medium` is not a dsh one, and every flavor that builds its
     * rows from a catalog (opencode, grok, pi, cursor, copilot, kimi) has no
     * ladder at all until that catalog answers.
     *
     * A session whose rows are not ready therefore moves nothing: an invented
     * four-level list would post a level the agent does not have.
     *
     * @return the value to send (`null` = the Default row, which clears the
     *   override), or null when this press changes nothing.
     */
    fun effortShortcutNext(config: SessionConfigUi, step: EffortStep): CatalogOption? {
        val options = config.effortOptions ?: return null
        // Claude stores the raw effort (`HIGH` may be in there); its rows are the
        // normalized levels, so compare in the rows' spelling.
        val current = if (config.flavor == "claude") {
            ModelCatalog.normalizeClaudeEffort(config.effort)
        } else {
            config.effort
        }
        val next = nextEffortOption(
            options = options,
            current = current,
            step = step,
            includeDefaultRow = config.flavor != "codex",
        ) ?: return null
        // Web: `if (next.value !== current) apply(next.value)`.
        return next.takeIf { it.value != current }
    }

    private fun effortLabel(effort: String): String =
        CODEX_EFFORT_LABELS[effort] ?: effort.replaceFirstChar { it.uppercaseChar() }

    /**
     * `getCodexModelReasoningEfforts` — the active model's (selection, else
     * default, else first row) supported efforts, normalized; null when the
     * catalog is empty or the row advertises none.
     */
    fun codexModelReasoningEfforts(models: List<CodexModelSummary>, model: String?): List<String>? {
        val normalizedModelId = model?.trim()
        val resolved = if (normalizedModelId.isNullOrEmpty() || normalizedModelId == "auto") {
            models.firstOrNull { it.isDefault } ?: models.firstOrNull()
        } else {
            models.firstOrNull { it.id == normalizedModelId }
        }
        val efforts = resolved?.supportedReasoningEfforts ?: return null
        val normalized = efforts.map { it.trim().lowercase() }.filter { it.isNotEmpty() }.distinct()
        return normalized.ifEmpty { null }
    }

    /**
     * `buildDynamicReasoningEffortOptions` — Default first, the current effort
     * injected when it is not among the dynamic values, then the rows.
     */
    fun dynamicReasoningEffortOptions(
        currentEffort: String?,
        dynamic: List<OpencodeReasoningEffortOption>,
    ): List<CatalogOption> {
        val normalizedCurrent = normalizeCodexReasoningEffort(currentEffort)
        val options = mutableListOf(CatalogOption(value = null, label = "Default"))
        if (normalizedCurrent != null && dynamic.none { it.value == normalizedCurrent }) {
            options += CatalogOption(normalizedCurrent, effortLabel(normalizedCurrent))
        }
        dynamic.forEach { row ->
            options += CatalogOption(row.value, row.name?.takeIf { it.isNotBlank() } ?: effortLabel(row.value))
        }
        return options
    }

    /**
     * Codex rows (`getCodexComposerReasoningEffortOptions`, flavor `codex`):
     * dynamic values when the active model advertises any, else the
     * `low/medium/high/xhigh` presets with an out-of-list current injected.
     */
    fun codexReasoningEffortOptions(currentEffort: String?, dynamicEfforts: List<String>?): List<CatalogOption> {
        if (!dynamicEfforts.isNullOrEmpty()) {
            return dynamicReasoningEffortOptions(currentEffort, dynamicEfforts.map { OpencodeReasoningEffortOption(it) })
        }
        val normalizedCurrent = normalizeCodexReasoningEffort(currentEffort)
        val options = mutableListOf(CatalogOption(value = null, label = "Default"))
        if (normalizedCurrent != null && normalizedCurrent !in CODEX_EFFORT_PRESETS) {
            options += CatalogOption(normalizedCurrent, effortLabel(normalizedCurrent))
        }
        CODEX_EFFORT_PRESETS.forEach { preset ->
            options += CatalogOption(preset, CODEX_EFFORT_LABELS.getValue(preset))
        }
        return options
    }

    /**
     * DSH rows (`getCodexComposerReasoningEffortOptions`, flavor `dsh`): the
     * fixed thought_level preset set with Default first and an out-of-list
     * current injected — never hidden (web parity; the presets are static,
     * no catalog dependency).
     */
    fun dshReasoningEffortOptions(currentEffort: String?): List<CatalogOption> =
        dynamicReasoningEffortOptions(
            currentEffort,
            DSH_EFFORT_PRESETS.map { OpencodeReasoningEffortOption(it) },
        )

    /**
     * Hermes rows (`getCodexComposerReasoningEffortOptions`, flavor
     * `hermes`): the fuller fixed thought_level preset set with Default
     * first and an out-of-list current injected — never hidden (web parity;
     * the presets are static, no catalog dependency).
     */
    fun hermesReasoningEffortOptions(currentEffort: String?): List<CatalogOption> =
        dynamicReasoningEffortOptions(
            currentEffort,
            HERMES_EFFORT_PRESETS.map { OpencodeReasoningEffortOption(it, HERMES_EFFORT_LABELS[it]) },
        )

    /**
     * Opencode rows — hidden entirely (null) while there are no dynamic
     * options; the static create-form fallback never applies to a live
     * session (web returns `[]` and withholds the handler).
     */
    fun opencodeReasoningEffortOptions(
        currentEffort: String?,
        dynamic: List<OpencodeReasoningEffortOption>?,
    ): List<CatalogOption>? =
        if (dynamic.isNullOrEmpty()) null else dynamicReasoningEffortOptions(currentEffort, dynamic)

    /**
     * Grok rows — `Default` (null) first, then the RPC options; hidden (null)
     * while the list is empty (the session sheet has no static fallback, and
     * no current-injection: unknown values simply render unselected).
     */
    fun grokReasoningEffortOptions(options: List<GrokReasoningEffortOption>?): List<CatalogOption>? {
        if (options.isNullOrEmpty()) return null
        return listOf(CatalogOption(value = null, label = "Default")) +
            options.map { CatalogOption(it.value, it.name?.takeIf { name -> name.isNotBlank() } ?: it.value) }
    }

    // -------------------------------------------------------- pi thinking --

    /**
     * `selectedPiModel` memo — the provider-qualified ref
     * (`metadata.piSelectedModel`) wins over the bare modelId: two providers
     * may share a modelId and the wrong row would send the wrong provider.
     */
    fun piSelectedModel(models: List<PiModelSummary>, model: String?, ref: PiSelectedModelRef?): PiModelSummary? {
        if (ref != null) return models.firstOrNull { it.provider == ref.provider && it.modelId == ref.modelId }
        return model?.let { selected -> models.firstOrNull { it.modelId == selected } }
    }

    /**
     * `formatProviderLabel` (`piModelGroups.ts`): the provider as a heading —
     * its first letter capitalised and the rest as it is; a row that names no
     * provider (`''`/`unknown`) sits under "Other".
     */
    fun piProviderLabel(provider: String?): String {
        val raw = provider?.trim().orEmpty()
        if (raw.isEmpty() || raw == "unknown") return "Other"
        return raw.replaceFirstChar { it.uppercaseChar() }
    }

    /**
     * Pi's rows (`piModelGroups` + `HappyComposer`'s row list): the catalog's
     * models grouped by provider — each provider's models under its label, in
     * the catalog's order, the providers in the order they first appear — with
     * [group] as the heading and the raw provider in [sourceId], since the
     * pick posts the pair. Hidden (null) while the catalog is empty or failed:
     * the web never falls back to the generic synthesized list, which would
     * post a bare id the Pi runner cannot resolve.
     *
     * [selected] marks one row — the provider-qualified match. With none (the
     * catalog does not know the session's model) no row is marked and the
     * sheet falls back to comparing the bare modelId, as the web does.
     */
    fun piModelOptions(models: List<PiModelSummary>?, selected: PiModelSummary?): List<CatalogOption>? {
        if (models.isNullOrEmpty()) return null
        val providerOrder = models.map { it.provider.trim() }.distinct()
        return providerOrder.flatMap { provider ->
            models.filter { it.provider.trim() == provider }.map { model ->
                CatalogOption(
                    value = model.modelId,
                    label = model.name?.takeIf { it.isNotBlank() } ?: model.modelId,
                    group = piProviderLabel(provider),
                    sourceId = provider,
                    isCurrent = selected != null &&
                        selected.provider == model.provider &&
                        selected.modelId == model.modelId,
                )
            }
        }
    }

    /**
     * Pi thinking rows — the shared level filter; hidden (null) while the
     * selected model is unresolved (catalog loading/failed) or explicitly
     * `reasoning == false`.
     */
    fun piThinkingOptions(effort: String?, selected: PiModelSummary?): List<CatalogOption>? {
        if (selected == null || selected.reasoning == false) return null
        return FlavorModelOptions.piThinkingLevelOptions(effort, selected.thinkingLevelMap)
            .map { CatalogOption(it.value, it.label) }
    }

    // ------------------------------------------------------- cursor variant --

    /**
     * Variant rows for the session sheet — the current base's variants with
     * the base default pinned first (`buildCursorEffortPickerOptionsWithDefaultFirst`).
     * Null hides the section (no picker, flat mode, or single-variant base).
     */
    fun cursorVariantOptions(picker: CursorModels.PickerState?): List<CatalogOption>? {
        if (picker == null || !picker.showVariantPicker) return null
        return CursorModels.variantOptionsDefaultFirst(picker.baseKey, picker.catalog)
            .map { CatalogOption(it.value, it.label) }
    }

    /**
     * `resolveSessionCursorVariantSelectValue` — highlight the exact wire, or
     * the best-matching CLI sku when the hub still stores the ACP wire.
     */
    fun cursorVariantSelected(model: String?, options: List<CatalogOption>): String? {
        if (model == null || options.isEmpty()) return null
        val trimmed = model.trim()
        options.firstOrNull { it.value == trimmed }?.let { return it.value }
        if (trimmed.contains('[')) {
            return CursorModels.findBestCliSkuForAcpWire(trimmed, options.mapNotNull { it.value })
        }
        return null
    }
}
