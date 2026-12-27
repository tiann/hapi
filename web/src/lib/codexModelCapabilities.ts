import type { CodexModelSummary } from '@/types/api'

type ModelSelection = string | { modelId: string } | null | undefined

function normalizeEfforts(efforts: readonly string[] | undefined): string[] | undefined {
    if (!efforts) return undefined

    const normalized = [...new Set(
        efforts
            .map((effort) => effort.trim().toLowerCase())
            .filter(Boolean)
    )]
    return normalized.length > 0 ? normalized : undefined
}

export function resolveCodexModel(
    models: readonly CodexModelSummary[],
    model: ModelSelection,
    flavor?: string | null
): CodexModelSummary | null {
    const normalizedModelId = (typeof model === 'string' ? model : model?.modelId)?.trim()
    if (!normalizedModelId || normalizedModelId === 'auto') {
        return models.find((model) => model.isDefault) ?? (flavor === 'dcl' ? null : models[0] ?? null)
    }

    return models.find((model) => model.id === normalizedModelId) ?? null
}

export function getCodexModelReasoningEfforts(
    models: readonly CodexModelSummary[],
    model: ModelSelection,
    flavor?: string | null
): string[] | undefined {
    const advertised = resolveCodexModel(models, model, flavor)?.supportedReasoningEfforts
    const normalized = normalizeEfforts(advertised)
    // DCL's empty list explicitly disables reasoning; default resets the override.
    if (flavor === 'dcl' && advertised) {
        return (normalized ?? []).filter(value => value !== 'default')
    }
    return normalized
}

export function supportsCodexReasoningEffort(
    models: readonly CodexModelSummary[],
    model: ModelSelection,
    effort: string | null | undefined,
    flavor?: string | null
): boolean | undefined {
    const supportedEfforts = getCodexModelReasoningEfforts(models, model, flavor)
    if (!supportedEfforts) return undefined
    if (!effort || (flavor === 'dcl' && effort === 'default')) return true
    return supportedEfforts.includes(effort.trim().toLowerCase())
}
