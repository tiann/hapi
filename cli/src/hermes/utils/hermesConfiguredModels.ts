import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { HermesModelSummary } from '@hapi/protocol/apiTypes'

interface HermesYamlProviderConfig {
    models?: unknown
}

interface HermesYamlConfig {
    model?: {
        provider?: unknown
    }
    providers?: Record<string, HermesYamlProviderConfig | undefined>
}

/**
 * Matches Hermes's `_normalize_custom_provider_name` / `custom_provider_slug`
 * (`value.strip().lower().replace(" ", "-")`).
 */
export function normalizeHermesCustomProvider(providerName: string): string {
    let normalized = providerName.trim().toLowerCase()
    if (normalized.startsWith('custom:')) {
        normalized = normalized.slice('custom:'.length).trim()
    }
    return normalized.replace(/ /g, '-')
}

export function formatHermesCustomModelId(providerName: string, modelName: string): string {
    const normalizedProvider = normalizeHermesCustomProvider(providerName)
    if (!normalizedProvider || normalizedProvider === 'custom') {
        return `custom:${modelName}`
    }
    return `custom:${normalizedProvider}:${modelName}`
}

function defaultHermesConfigPath(): string {
    return join(process.env.HERMES_HOME || join(homedir(), '.hermes'), 'config.yaml')
}

function readParsedHermesConfig(configPath: string): HermesYamlConfig | null {
    if (!existsSync(configPath)) return null

    let parsed: HermesYamlConfig | null = null
    try {
        parsed = parseYaml(readFileSync(configPath, 'utf8')) as HermesYamlConfig | null
    } catch {
        return null
    }
    if (!parsed || typeof parsed !== 'object') return null
    return parsed
}

function extractConfiguredModelEntry(entry: unknown): { id: string; name?: string } | null {
    if (typeof entry === 'string') {
        const id = entry.trim()
        return id ? { id } : null
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>
        const id = typeof record.id === 'string' ? record.id.trim() : ''
        if (!id) return null
        const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : undefined
        return name ? { id, name } : { id }
    }
    return null
}

function resolveActiveProviderContext(parsed: HermesYamlConfig | null): {
    rawActiveProvider: string
    providerDisplayName: string
    normalizedActiveProvider: string
    activeProviderKey: string | null
    activeProviderConfig: HermesYamlProviderConfig | null
    knownProviderSlugs: Set<string>
} {
    const rawActiveProvider = typeof parsed?.model?.provider === 'string'
        ? parsed.model.provider.trim()
        : ''
    const normalizedActiveProvider = normalizeHermesCustomProvider(rawActiveProvider)
    const providers = parsed?.providers && typeof parsed.providers === 'object'
        ? parsed.providers
        : null
    const knownProviderSlugs = new Set<string>()
    let activeProviderKey: string | null = null
    let activeProviderConfig: HermesYamlProviderConfig | null = null

    if (providers) {
        for (const [key, cfg] of Object.entries(providers)) {
            if (!cfg || typeof cfg !== 'object') continue
            const slug = normalizeHermesCustomProvider(key)
            if (slug && slug !== 'custom') {
                knownProviderSlugs.add(slug)
            }
            if (activeProviderKey === null && rawActiveProvider && (
                key === rawActiveProvider
                || slug === normalizedActiveProvider
            )) {
                activeProviderKey = key
                activeProviderConfig = cfg
            }
        }
    }
    if (
        rawActiveProvider.toLowerCase().startsWith('custom:')
        && normalizedActiveProvider
        && normalizedActiveProvider !== 'custom'
    ) {
        knownProviderSlugs.add(normalizedActiveProvider)
    }

    return {
        rawActiveProvider,
        providerDisplayName: activeProviderKey ?? rawActiveProvider,
        normalizedActiveProvider,
        activeProviderKey,
        activeProviderConfig,
        knownProviderSlugs
    }
}

function displayModelName(modelId: string, normalizedProvider: string): string {
    if (normalizedProvider && normalizedProvider !== 'custom') {
        const qualifiedPrefix = `custom:${normalizedProvider}:`
        if (modelId.toLowerCase().startsWith(qualifiedPrefix)) {
            return modelId.slice(qualifiedPrefix.length)
        }
        const barePrefix = `${normalizedProvider}:`
        if (modelId.toLowerCase().startsWith(barePrefix)) {
            return modelId.slice(barePrefix.length)
        }
    }
    return modelId.includes(':') ? modelId.slice(modelId.indexOf(':') + 1) : modelId
}

function findMatchingAcpModel(
    acpModels: ReadonlyArray<HermesModelSummary>,
    providerName: string,
    modelName: string
): HermesModelSummary | undefined {
    const normalizedProvider = normalizeHermesCustomProvider(providerName)
    const canonicalId = formatHermesCustomModelId(providerName, modelName).toLowerCase()
    const rawProvider = providerName.trim().toLowerCase()
    const candidateIds = new Set<string>([canonicalId])
    if (normalizedProvider && normalizedProvider !== 'custom') {
        candidateIds.add(`custom:${rawProvider}:${modelName}`.toLowerCase())
        candidateIds.add(`${normalizedProvider}:${modelName}`.toLowerCase())
        candidateIds.add(`${rawProvider}:${modelName}`.toLowerCase())
    } else {
        candidateIds.add(modelName.toLowerCase())
    }
    return acpModels.find((entry) => candidateIds.has(entry.modelId.trim().toLowerCase()))
}

function canonicalizeAcpMatchedModelId(
    acpMatch: HermesModelSummary | undefined,
    providerName: string,
    modelName: string
): string {
    const canonical = formatHermesCustomModelId(providerName, modelName)
    if (!acpMatch) return canonical
    const trimmed = acpMatch.modelId.trim()
    const normalizedProvider = normalizeHermesCustomProvider(providerName)
    if (normalizedProvider && normalizedProvider !== 'custom') {
        // Ensure named custom providers always use Hermes's hyphenated slug form
        // (`custom:<slug>:<model>`), even if an ACP candidate differed only by spaces/case.
        if (trimmed.toLowerCase() === canonical.toLowerCase()) {
            return trimmed
        }
        return canonical
    }
    return trimmed || canonical
}

export function normalizeHermesCurrentModelId(
    currentModelId: string | null | undefined,
    availableModels: ReadonlyArray<HermesModelSummary>,
    configPath: string = defaultHermesConfigPath()
): string | null {
    const current = typeof currentModelId === 'string' ? currentModelId.trim() : ''
    if (!current) return null

    const parsed = readParsedHermesConfig(configPath)
    const {
        rawActiveProvider,
        normalizedActiveProvider,
        activeProviderKey,
        knownProviderSlugs
    } = resolveActiveProviderContext(parsed)

    const isNamedActiveProvider = Boolean(
        normalizedActiveProvider
        && normalizedActiveProvider !== 'custom'
        && (activeProviderKey !== null || rawActiveProvider.toLowerCase().startsWith('custom:'))
    )

    if (current.toLowerCase().startsWith('custom:')) {
        const suffix = current.slice('custom:'.length).trim()
        if (suffix) {
            const colonIdx = suffix.indexOf(':')
            if (colonIdx > 0) {
                const candidateProvider = normalizeHermesCustomProvider(suffix.slice(0, colonIdx))
                const remainder = suffix.slice(colonIdx + 1).trim()
                if (remainder && knownProviderSlugs.has(candidateProvider)) {
                    const canonicalQualified = `custom:${candidateProvider}:${remainder}`
                    const matched = availableModels.find(
                        (entry) => entry.modelId.toLowerCase() === canonicalQualified.toLowerCase()
                    )
                    return matched ? matched.modelId : canonicalQualified
                }
            }
            if (isNamedActiveProvider) {
                const qualified = `custom:${normalizedActiveProvider}:${suffix}`
                const matched = availableModels.find(
                    (entry) => entry.modelId.toLowerCase() === qualified.toLowerCase()
                )
                return matched ? matched.modelId : qualified
            }
        }
    }

    const exact = availableModels.find((entry) => entry.modelId === current)
    if (exact) return exact.modelId
    const caseInsensitive = availableModels.find((entry) => entry.modelId.toLowerCase() === current.toLowerCase())
    return caseInsensitive ? caseInsensitive.modelId : current
}

export function resolveHermesConfigModels(
    configPath: string = defaultHermesConfigPath(),
    currentModelId?: string | null,
    acpAvailableModels?: ReadonlyArray<HermesModelSummary> | null
): HermesModelSummary[] | null {
    const parsed = readParsedHermesConfig(configPath)
    if (!parsed) return null

    const providers = parsed.providers
    if (!providers || typeof providers !== 'object') return null

    const {
        providerDisplayName,
        normalizedActiveProvider,
        activeProviderKey,
        activeProviderConfig
    } = resolveActiveProviderContext(parsed)

    if (!activeProviderKey || !activeProviderConfig || !Array.isArray(activeProviderConfig.models) || activeProviderConfig.models.length === 0) {
        return null
    }

    const activeNamedModelsLower = new Set<string>()
    for (const rawEntry of activeProviderConfig.models) {
        const parsedEntry = extractConfiguredModelEntry(rawEntry)
        if (parsedEntry) {
            activeNamedModelsLower.add(parsedEntry.id.toLowerCase())
        }
    }
    if (activeNamedModelsLower.size === 0) {
        return null
    }

    const acpModels = Array.isArray(acpAvailableModels)
        ? acpAvailableModels.filter((entry) => typeof entry.modelId === 'string' && entry.modelId.trim().length > 0)
        : []

    const result: HermesModelSummary[] = []
    const seenLower = new Set<string>()

    const addProviderModels = (providerName: string, rawModels: unknown) => {
        if (!Array.isArray(rawModels)) return
        for (const rawEntry of rawModels) {
            const entry = extractConfiguredModelEntry(rawEntry)
            if (!entry) continue
            const acpMatch = findMatchingAcpModel(acpModels, providerName, entry.id)
            const modelId = canonicalizeAcpMatchedModelId(acpMatch, providerName, entry.id)
            const keyLower = modelId.toLowerCase()
            if (seenLower.has(keyLower)) continue
            seenLower.add(keyLower)
            result.push({
                modelId,
                name: acpMatch?.name?.trim() || entry.name || entry.id,
                description: acpMatch?.description?.trim() || `Provider: ${providerName}`
            })
        }
    }

    addProviderModels(activeProviderKey, activeProviderConfig.models)
    for (const [providerName, providerConfig] of Object.entries(providers)) {
        if (providerName === activeProviderKey || !providerConfig) continue
        addProviderModels(providerName, providerConfig.models)
    }

    for (const entry of acpModels) {
        const modelId = entry.modelId.trim()
        const keyLower = modelId.toLowerCase()
        if (seenLower.has(keyLower)) continue
        // Avoid re-adding an unqualified generic `custom:<model>` ACP row when the
        // named default provider already emitted `custom:<provider>:<model>`.
        if (
            normalizedActiveProvider
            && normalizedActiveProvider !== 'custom'
            && keyLower.startsWith('custom:')
        ) {
            const suffix = modelId.slice('custom:'.length).trim()
            const suffixLower = suffix.toLowerCase()
            if (
                activeNamedModelsLower.has(suffixLower)
                && seenLower.has(`custom:${normalizedActiveProvider}:${suffixLower}`)
            ) {
                continue
            }
        }
        seenLower.add(keyLower)
        result.push({
            modelId,
            ...(entry.name ? { name: entry.name } : {}),
            ...(entry.description ? { description: entry.description } : {})
        })
    }

    const resolvedCurrent = normalizeHermesCurrentModelId(currentModelId, result, configPath)
    if (resolvedCurrent && !seenLower.has(resolvedCurrent.toLowerCase())) {
        seenLower.add(resolvedCurrent.toLowerCase())
        result.unshift({
            modelId: resolvedCurrent,
            name: displayModelName(resolvedCurrent, normalizedActiveProvider),
            description: `Provider: ${providerDisplayName} • current`
        })
    }

    return result.length > 0 ? result : null
}
