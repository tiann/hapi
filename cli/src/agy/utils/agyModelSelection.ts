import {
    AGY_EFFORT_LEVELS,
    getAgyModelChoices,
    splitAgyModelSelection,
    type AgyEffortLevel,
    type AgyModelChoice,
    type AgyModelSummary,
} from '@hapi/protocol'

export type AgyModelSelection = { model: string | null; effort: AgyEffortLevel | null }

function normalizeAgyCatalogLookupKey(value: string): string {
    return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** Extract a trailing `(Low|Medium|High|XHigh|Max)` tag from a human-facing display label. */
export function extractAgyDisplayEffort(model: string | null | undefined): AgyEffortLevel | null {
    const value = model?.trim()
    if (!value) return null
    const match = /\((low|medium|high|xhigh|max)\)\s*$/i.exec(value)
    return match ? (match[1]!.toLowerCase() as AgyEffortLevel) : null
}

/**
 * Map a human-facing Antigravity display label (e.g. `"Gemini Neon (High)"`,
 * `"Gemini Neon"`, `"Orchestrator (Neon)"`) or case-variant wire ID back to its
 * canonical catalog `modelId`. Returns the trimmed input when not matched.
 */
export function resolveAgyCatalogModel(
    model: string | null | undefined,
    catalog: readonly AgyModelSummary[],
    precomputedChoices?: readonly AgyModelChoice[],
): string | null {
    const original = model?.trim() || null
    if (!original || original === 'auto' || original === 'default') return null
    const choices = precomputedChoices ?? getAgyModelChoices(catalog)
    const split = splitAgyModelSelection(original)
    if (
        catalog.some((entry) => entry.modelId === original)
        || choices.some((choice) => choice.modelId === original || choice.modelId === split.model)
    ) {
        return original
    }
    const lookupKey = normalizeAgyCatalogLookupKey(original)
    const byCatalogId = catalog.find((entry) => normalizeAgyCatalogLookupKey(entry.modelId) === lookupKey)
    if (byCatalogId) return byCatalogId.modelId
    const byChoiceId = choices.find((choice) => normalizeAgyCatalogLookupKey(choice.modelId) === lookupKey)
    if (byChoiceId) return byChoiceId.modelId
    const byCatalogName = catalog.find(
        (entry) => entry.name && normalizeAgyCatalogLookupKey(entry.name) === lookupKey
    )
    if (byCatalogName) return byCatalogName.modelId
    const byChoiceName = choices.find(
        (choice) => normalizeAgyCatalogLookupKey(choice.name) === lookupKey
    )
    if (byChoiceName) return byChoiceName.modelId
    return original
}

/** Normalize launch/resume and RPC config against the catalog, before it is queued. */
export function normalizeAgyModelSelection(
    model: string | null | undefined,
    effort: string | null | undefined,
    catalog: readonly AgyModelSummary[],
): AgyModelSelection {
    if (effort != null && !(AGY_EFFORT_LEVELS as readonly string[]).includes(effort)) {
        throw new Error(`Invalid Antigravity effort: ${effort}`)
    }
    const choices = getAgyModelChoices(catalog)
    const resolvedModel = resolveAgyCatalogModel(model, catalog, choices)
    const split = splitAgyModelSelection(resolvedModel)
    const choice = choices.find((candidate) => candidate.modelId === resolvedModel)
        ?? choices.find((candidate) => candidate.modelId === split.model)

    // A catalog entry with no variants is a fixed model. Do not turn its name
    // into a base model that agy may not support, or carry a previous model's effort.
    if (choice && choice.supportedEfforts.length === 0) {
        return { model: choice.modelId, effort: null }
    }
    const selectedEffort = effort === undefined ? split.effort : effort as AgyEffortLevel | null
    if (choice) {
        if (selectedEffort && !choice.supportedEfforts.includes(selectedEffort)) {
            throw new Error(`Antigravity model ${choice.modelId} does not support effort ${selectedEffort}`)
        }
        return { model: choice.modelId, effort: selectedEffort }
    }

    // An unavailable/stale catalog cannot prove a native suffix model or
    // parenthesized display label has a configurable base. Keep its exact
    // identifier unless the requested effort would conflict; custom model
    // names are never rewritten by suffix guessing.
    const embeddedEffort = split.effort ?? extractAgyDisplayEffort(resolvedModel)
    if (embeddedEffort) {
        if (effort !== undefined && effort !== embeddedEffort) {
            throw new Error(`Cannot change effort for ${resolvedModel}: refresh the Antigravity model catalog first`)
        }
        return { model: resolvedModel, effort: null }
    }
    return { model: split.model, effort: selectedEffort }
}
