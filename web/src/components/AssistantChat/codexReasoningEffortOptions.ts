import { requiresRuntimeEffortOptions, usesFixedEffortOptions } from '@hapi/protocol'

export type CodexComposerReasoningEffortOption = {
    value: string | null
    label: string
}

export type ComposerReasoningEffortSourceOption = {
    value: string
    name?: string
}

const CODEX_REASONING_EFFORT_PRESETS = ['low', 'medium', 'high', 'xhigh'] as const
const CODEX_REASONING_EFFORT_LABELS: Record<string, string> = {
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'XHigh',
    max: 'Max',
    ultra: 'Ultra'
}

// DSH advertises a single session-wide `reasoning_effort` config option
// (category thought_level). Only explicit levels are listed here: the
// provider-default '' entry maps to the null Default option, and the stock
// deepseek adapter always declares a default effort, so its option never
// offers '' — sending it is rejected. The static presets below stand in only
// until the live option arrives; they carry no Default row on purpose.
export const DSH_REASONING_EFFORT_PRESETS = ['off', 'low', 'high', 'max'] as const

/** Source options for SessionChat's dsh picker while the live option is undiscovered. */
export function getDshReasoningEffortSourceOptions(): ComposerReasoningEffortSourceOption[] {
    return DSH_REASONING_EFFORT_PRESETS.map((value) => ({ value }))
}

/** The part of the session's dsh catalog the composer's effort picker reads. */
export interface DshSessionEffortCatalog {
    /** Undefined while undiscovered; `[]` once the current model says it has no thought levels. */
    effortOptions?: Array<{ value: string; name?: string }>
    /** A model pick is applied by the next turn; until then the catalog's
     *  levels belong to the PREVIOUS model. */
    modelSwitchPending?: boolean
}

/** Source options for SessionChat's dsh picker from the live session catalog.
 * While a model switch is pending there is nothing to pick — the levels on
 * offer are the previous model's, and offering them to the new one is how an
 * unsupported effort gets requested — so the picker hides (`[]`) until the
 * catalog confirms the switch. Undiscovered (`effortOptions` undefined, or no
 * catalog yet) falls back to the static presets, like before. */
export function getDshReasoningEffortOptionsFromCatalog(
    catalog: DshSessionEffortCatalog | null | undefined
): ComposerReasoningEffortSourceOption[] {
    if (catalog?.modelSwitchPending) return []
    if (!catalog || catalog.effortOptions === undefined) return getDshReasoningEffortSourceOptions()
    return catalog.effortOptions.map((option) => ({ value: option.value, name: option.name }))
}

function normalizeCodexComposerReasoningEffort(effort?: string | null): string | null {
    const trimmedEffort = effort?.trim().toLowerCase()
    if (!trimmedEffort || trimmedEffort === 'default') {
        return null
    }

    return trimmedEffort
}

function formatCodexReasoningEffortLabel(effort: string): string {
    return CODEX_REASONING_EFFORT_LABELS[effort as keyof typeof CODEX_REASONING_EFFORT_LABELS]
        ?? `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`
}

function buildDynamicReasoningEffortOptions(
    currentEffort: string | null,
    dynamicOptions: ComposerReasoningEffortSourceOption[],
    options: { defaultEntry: boolean } = { defaultEntry: true }
): CodexComposerReasoningEffortOption[] {
    const filteredOptions = dynamicOptions.filter(
        (option) => normalizeCodexComposerReasoningEffort(option.value) !== null
    )
    const optionValues = new Set(filteredOptions.map((option) => option.value))
    const effortOptions: CodexComposerReasoningEffortOption[] = options.defaultEntry
        ? [{ value: null, label: 'Default' }]
        : []

    if (currentEffort && !optionValues.has(currentEffort)) {
        effortOptions.push({
            value: currentEffort,
            label: formatCodexReasoningEffortLabel(currentEffort)
        })
    }

    effortOptions.push(...filteredOptions.map((option) => ({
        value: option.value,
        label: option.name ?? formatCodexReasoningEffortLabel(option.value)
    })))

    return effortOptions
}

export function getCodexComposerReasoningEffortOptions(
    currentEffort?: string | null,
    flavor?: string | null,
    dynamicOptions?: ComposerReasoningEffortSourceOption[] | null
): CodexComposerReasoningEffortOption[] {
    const normalizedCurrentEffort = normalizeCodexComposerReasoningEffort(currentEffort)

    if (requiresRuntimeEffortOptions(flavor)) {
        if (!dynamicOptions || dynamicOptions.length === 0) {
            return []
        }
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, dynamicOptions)
    }

    if (usesFixedEffortOptions(flavor)) {
        // dsh (the fixed-presets flavor): the live list describes the CURRENT
        // model — empty means the model has no thought levels (nothing to
        // pick), undefined means undiscovered (the static presets stand in).
        // dsh's stock adapter always declares a default effort, so "" is not a
        // selectable level and the Default row only exists when the live list
        // actually offers it.
        if (dynamicOptions && dynamicOptions.length === 0) {
            return []
        }
        const sourceOptions = dynamicOptions && dynamicOptions.length > 0
            ? dynamicOptions
            : getDshReasoningEffortSourceOptions()
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, sourceOptions, {
            defaultEntry: sourceOptions.some((option) => option.value === '')
        })
    }

    if (dynamicOptions && dynamicOptions.length > 0) {
        return buildDynamicReasoningEffortOptions(normalizedCurrentEffort, dynamicOptions)
    }

    const options: CodexComposerReasoningEffortOption[] = [
        { value: null, label: 'Default' }
    ]

    if (
        normalizedCurrentEffort
        && !(CODEX_REASONING_EFFORT_PRESETS as readonly string[]).includes(normalizedCurrentEffort)
    ) {
        options.push({
            value: normalizedCurrentEffort,
            label: formatCodexReasoningEffortLabel(normalizedCurrentEffort)
        })
    }

    options.push(...CODEX_REASONING_EFFORT_PRESETS.map((effort) => ({
        value: effort,
        label: CODEX_REASONING_EFFORT_LABELS[effort]
    })))

    return options
}
