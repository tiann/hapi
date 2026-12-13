package app.hapi.protocol.catalog

import app.hapi.protocol.wire.AgyModelSummary
import app.hapi.protocol.wire.CopilotModelSummary
import app.hapi.protocol.wire.KimiModelSummary

/*
 * The running session's own model pickers for the flavors the hub serves
 * catalogs over ACP (web `SessionChat.tsx`: its `copilotModelOptions` and
 * `kimiModelOptions` memos, `buildAgyComposerModelOptions`, and the composer's
 * `getAgyModelOptions` in `AssistantChat/modelOptions.ts`), plus the port of
 * `shared/src/agyModels.ts` they read agy catalogs through.
 */

/** `AGY_EFFORT_LEVELS` — the declaration order the picker keeps. */
val AGY_EFFORT_LEVELS: List<String> = listOf("low", "medium", "high", "xhigh", "max")

/** `AgyModelChoice`: a base model and the effort levels its catalog variants establish. */
data class AgyModelChoice(
    val modelId: String,
    val name: String,
    val supportedEfforts: List<String>,
)

/** `AGY_MODEL_PRESETS` — `Object.keys(AGY_MODEL_LABELS)`, in that order. */
fun agyPresetCatalog(labels: Map<String, String>): List<AgyModelSummary> =
    labels.map { (modelId, name) -> AgyModelSummary(modelId = modelId, name = name) }

/** `AGY_EFFORT_LABELS`-equivalent of the web's inline map: `xhigh → XHigh`, otherwise a capitalized level. */
fun agyEffortLabel(level: String): String =
    if (level == "xhigh") "XHigh" else level.replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }

/**
 * `splitAgyModelSelection`: the base model and effort of an agy session's
 * model string. `auto`/`default`/blank is no model at all; a known family
 * name with an effort suffix splits (custom names may end in such a word
 * without being variants, so only those families do).
 */
fun splitAgyModelSelection(model: String?): Pair<String?, String?> {
    val value = model?.trim().orEmpty()
    if (value.isEmpty() || value == "auto" || value == "default") return null to null
    val match = AGY_VARIANT_RE.matchEntire(value) ?: return value to null
    return match.groupValues[1] to match.groupValues[2]
}

private val AGY_VARIANT_RE = Regex("^(gemini-.+|claude-.+|gpt-oss-.+)-(low|medium|high|xhigh|max)$")

/**
 * `getAgyModelChoices`: the base models of a catalog, each with the efforts
 * its variants establish. A model with one variant (GPT-OSS Medium) does not
 * establish adjustable effort: that row stays the variant itself, with none.
 */
fun getAgyModelChoices(catalog: List<AgyModelSummary>): List<AgyModelChoice> {
    val effortsByModel = LinkedHashMap<String, LinkedHashSet<String>>()
    for (entry in catalog) {
        val (model, effort) = splitAgyModelSelection(entry.modelId)
        if (model == null || effort == null) continue
        effortsByModel.getOrPut(model) { LinkedHashSet() }.add(effort)
    }

    val choices = LinkedHashMap<String, AgyModelChoice>()
    for (entry in catalog) {
        val (model, effort) = splitAgyModelSelection(entry.modelId)
        if (model == null) continue
        val efforts = effortsByModel[model]
        val adjustable = efforts != null && efforts.size > 1
        val modelId = if (adjustable) model else entry.modelId
        if (choices.containsKey(modelId)) continue
        // Web: `entry.name?.replace(…) ?? model` — a variant's label ends in ` (High)`;
        // the base keeps the part before it, and an unlabeled variant is named by its base.
        val name = if (adjustable && effort != null) {
            entry.name?.replace(Regex("\\s*\\(${Regex.escape(effort)}\\)$", RegexOption.IGNORE_CASE), "") ?: model
        } else {
            entry.name ?: entry.modelId
        }
        choices[modelId] = AgyModelChoice(
            modelId = modelId,
            name = name,
            supportedEfforts = if (adjustable) AGY_EFFORT_LEVELS.filter(efforts::contains) else emptyList(),
        )
    }
    return choices.values.toList()
}

/**
 * What an agy session's sheet shows of its model (web `agySelection`,
 * `agySelectedChoice`, `agyCurrentModel`, `agyCurrentEffort`,
 * `agyEffortOptions`): the base model in hand — the catalog's row for the
 * session's exact model, else for its base —, the effort in force (the
 * session's own, else the one its model string carries; none for a model
 * without adjustable effort), and that model's effort rows.
 */
data class AgySessionSelection(
    /** Web `agyCurrentModel`: what a pick or an effort change is sent as. */
    val currentModel: String?,
    /** Web `agyCurrentEffort`. */
    val currentEffort: String?,
    /** Web `agyEffortOptions`: empty when the model has no adjustable effort. */
    val effortOptions: List<CatalogOption>,
    /** The choice [currentModel] resolved to; null for a model the choices do not have. */
    val choice: AgyModelChoice?,
)

fun agySessionSelection(
    choices: List<AgyModelChoice>,
    sessionModel: String?,
    sessionEffort: String?,
): AgySessionSelection {
    val selection = splitAgyModelSelection(sessionModel)
    val sessionModelId = sessionModel?.trim().orEmpty()
    val selected = choices.firstOrNull { it.modelId == sessionModelId }
        ?: selection.first?.let { base -> choices.firstOrNull { it.modelId == base } }
    val currentModel = selected?.modelId ?: sessionModel
    val currentEffort = if (selected != null && selected.supportedEfforts.isNotEmpty()) {
        sessionEffort ?: selection.second
    } else {
        null
    }
    return AgySessionSelection(
        currentModel = currentModel,
        currentEffort = currentEffort,
        effortOptions = selected?.supportedEfforts?.map { CatalogOption(value = it, label = agyEffortLabel(it)) } ?: emptyList(),
        choice = selected,
    )
}

/**
 * The effort to send along with an agy model change (web `effortChange` in
 * `applyModelChange`): the one in force when the picked model offers it,
 * else null — the session never runs a model with an effort it does not
 * offer.
 */
fun agyEffortForModelChange(
    choices: List<AgyModelChoice>,
    nextModel: String?,
    currentEffort: String?,
): String? {
    val next = choices.firstOrNull { it.modelId == nextModel } ?: return null
    return currentEffort?.takeIf { it in next.supportedEfforts }
}

/** Web `buildKimiSessionModelOptions`: Default (null — cleared over `session/set_model`) plus the discovered models, provider-qualified labels. */
fun kimiSessionModelOptions(models: List<KimiModelSummary>): List<CatalogOption> =
    listOf(CatalogOption(value = null, label = "Default")) +
        models.map { model ->
            val label = if (model.provider != null) {
                "${model.provider} — ${model.name ?: model.modelId}"
            } else {
                model.name ?: model.modelId
            }
            CatalogOption(value = model.modelId, label = label)
        }

/** Web `copilotModelOptions` (SessionChat.tsx): Auto (null) plus the discovered models, a catalog `auto` row dropped for the sentinel's own. */
fun copilotSessionModelOptions(models: List<CopilotModelSummary>): List<CatalogOption> =
    listOf(CatalogOption(value = null, label = "Auto")) +
        models.filter { it.modelId != "auto" }
            .map { CatalogOption(value = it.modelId, label = it.name ?: it.modelId) }

/**
 * Web `getAgyModelOptions` over `buildAgyComposerModelOptions`: the machine
 * catalog's choices once it answered ([machineCatalog] non-empty), else the
 * presets' — and neither carries a null row: agy has no mid-session "back
 * to default". A session model no list has stays selectable, right after
 * where the default row would be, named by the preset table when it is one.
 */
fun agySessionModelOptions(
    machineCatalog: List<AgyModelSummary>?,
    presets: List<AgyModelSummary>,
    currentModel: String?,
): List<CatalogOption> {
    val machine = machineCatalog.orEmpty()
    val choices = getAgyModelChoices(if (machine.isNotEmpty()) machine else presets)
    val options = choices.map { CatalogOption(value = it.modelId, label = it.name) }.toMutableList()
    val normalized = currentModel?.trim()
    if (normalized.isNullOrEmpty() || normalized == "auto" || normalized == "default") return options
    if (options.any { it.value == normalized }) return options
    val label = presets.firstOrNull { it.modelId == normalized }?.name ?: normalized
    options.add(0, CatalogOption(value = normalized, label = label))
    return options
}
