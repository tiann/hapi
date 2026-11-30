import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { HermesModelSummary } from '@hapi/protocol/apiTypes'

interface HermesYamlProviderConfig {
    name?: unknown
    provider_key?: unknown
    base_url?: unknown
    enabled?: unknown
    discover_models?: unknown
    models_discovered?: unknown
    model?: unknown
    default_model?: unknown
    models?: unknown
}

interface HermesYamlConfig {
    model?: {
        provider?: unknown
    }
    providers?: Record<string, HermesYamlProviderConfig | undefined>
    custom_providers?: unknown
}

interface NormalizedProviderRecord {
    key: string
    displayName: string
    slug: string
    enabled: boolean
    discoverModels: boolean
    modelsDiscovered: boolean
    hasModelMap: boolean
    models: Array<{ id: string; name?: string }>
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

const FALSE_WORDS = new Set(['false', '0', 'no', 'off'])
const TRUE_WORDS = new Set(['true', '1', 'yes', 'on'])
const INTERNAL_MODEL_MAP_SENTINELS = new Set([
    '__discovered_model_catalog__',
    '__explicit_model_allowlist__'
])

function isTruthyFlag(flag: unknown): boolean {
    if (typeof flag === 'boolean') return flag
    if (typeof flag === 'string') return TRUE_WORDS.has(flag.trim().toLowerCase())
    if (typeof flag === 'number') return flag !== 0
    return false
}

function isProviderEntryEnabled(config: HermesYamlProviderConfig): boolean {
    const flag = config.enabled
    if (flag === undefined || flag === null) return true
    if (typeof flag === 'boolean') return flag
    if (typeof flag === 'string') return !FALSE_WORDS.has(flag.trim().toLowerCase())
    if (typeof flag === 'number') return flag !== 0
    return Boolean(flag)
}

function isDiscoverModelsEnabled(config: HermesYamlProviderConfig): boolean {
    const flag = config.discover_models
    if (flag === undefined || flag === null) return true
    if (typeof flag === 'boolean') return flag
    if (typeof flag === 'string') return !FALSE_WORDS.has(flag.trim().toLowerCase())
    if (typeof flag === 'number') return flag !== 0
    return Boolean(flag)
}

function isProviderModelsDiscovered(config: HermesYamlProviderConfig, slug: string): boolean {
    if (isTruthyFlag(config.models_discovered)) {
        return true
    }
    const hasModelMap = Boolean(config.models && typeof config.models === 'object' && !Array.isArray(config.models))
    if (hasModelMap) {
        const record = config.models as Record<string, unknown>
        if (isTruthyFlag(record.__discovered_model_catalog__)) {
            return true
        }
        // Native Ollama mappings without `discover_models: false` hold per-model
        // metadata while Hermes resolves the live native catalog over ACP.
        if (slug === 'ollama' && isDiscoverModelsEnabled(config)) {
            return true
        }
    }
    return false
}

function extractConfiguredModelEntry(entry: unknown): { id: string; name?: string } | null {
    if (typeof entry === 'string') {
        const id = entry.trim()
        return id ? { id } : null
    }
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>
        const rawId = typeof record.id === 'string' && record.id.trim()
            ? record.id.trim()
            : typeof record.name === 'string' && record.name.trim()
                ? record.name.trim()
                : ''
        if (!rawId) return null
        const name = typeof record.name === 'string' && record.name.trim() ? record.name.trim() : undefined
        return name ? { id: rawId, name } : { id: rawId }
    }
    return null
}

function extractProviderModels(config: HermesYamlProviderConfig): Array<{ id: string; name?: string }> {
    const extracted: Array<{ id: string; name?: string }> = []
    const seen = new Set<string>()
    const pushUnique = (item: { id: string; name?: string } | null) => {
        if (!item) return
        const lower = item.id.toLowerCase()
        if (seen.has(lower)) return
        seen.add(lower)
        extracted.push(item)
    }

    if (Array.isArray(config.models)) {
        for (const raw of config.models) {
            pushUnique(extractConfiguredModelEntry(raw))
        }
    } else if (config.models && typeof config.models === 'object') {
        for (const [modelKey, rawVal] of Object.entries(config.models as Record<string, unknown>)) {
            const id = modelKey.trim()
            if (!id || INTERNAL_MODEL_MAP_SENTINELS.has(id)) continue
            const name = rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal)
                && typeof (rawVal as Record<string, unknown>).name === 'string'
                && ((rawVal as Record<string, unknown>).name as string).trim()
                ? ((rawVal as Record<string, unknown>).name as string).trim()
                : undefined
            pushUnique(name ? { id, name } : { id })
        }
    }

    if (extracted.length === 0) {
        const fallbackModel = typeof config.model === 'string' && config.model.trim()
            ? config.model.trim()
            : typeof config.default_model === 'string' && config.default_model.trim()
                ? config.default_model.trim()
                : ''
        if (fallbackModel) {
            pushUnique({ id: fallbackModel })
        }
    }

    return extracted
}

function collectConfiguredProviders(parsed: HermesYamlConfig | null): {
    records: NormalizedProviderRecord[]
    knownProviderSlugs: Set<string>
} {
    const records: NormalizedProviderRecord[] = []
    const knownProviderSlugs = new Set<string>()
    const seenSlugs = new Set<string>()

    const addRecord = (fallbackKey: string, cfg: HermesYamlProviderConfig) => {
        const rawKey = typeof cfg.provider_key === 'string' && cfg.provider_key.trim()
            ? cfg.provider_key.trim()
            : fallbackKey.trim()
        const displayName = typeof cfg.name === 'string' && cfg.name.trim()
            ? cfg.name.trim()
            : rawKey
        const identity = rawKey || displayName
        if (!identity) return
        const slug = normalizeHermesCustomProvider(identity)
        if (slug && slug !== 'custom') {
            knownProviderSlugs.add(slug)
        }
        const displaySlug = normalizeHermesCustomProvider(displayName)
        if (displaySlug && displaySlug !== 'custom') {
            knownProviderSlugs.add(displaySlug)
        }
        const dedupeKey = slug || identity.toLowerCase()
        if (seenSlugs.has(dedupeKey)) return
        seenSlugs.add(dedupeKey)
        const hasModelMap = Boolean(cfg.models && typeof cfg.models === 'object' && !Array.isArray(cfg.models))
        records.push({
            key: identity,
            displayName: displayName || identity,
            slug,
            enabled: isProviderEntryEnabled(cfg),
            discoverModels: isDiscoverModelsEnabled(cfg),
            modelsDiscovered: isProviderModelsDiscovered(cfg, slug),
            hasModelMap,
            models: extractProviderModels(cfg)
        })
    }

    if (parsed?.providers && typeof parsed.providers === 'object' && !Array.isArray(parsed.providers)) {
        for (const [key, cfg] of Object.entries(parsed.providers)) {
            if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue
            addRecord(key, cfg)
        }
    }

    if (Array.isArray(parsed?.custom_providers)) {
        for (const rawEntry of parsed.custom_providers) {
            if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
            const cfg = rawEntry as HermesYamlProviderConfig
            const name = typeof cfg.name === 'string' ? cfg.name.trim() : ''
            const key = typeof cfg.provider_key === 'string' && cfg.provider_key.trim()
                ? cfg.provider_key.trim()
                : name
            if (!key) continue
            addRecord(key, cfg)
        }
    }

    return { records, knownProviderSlugs }
}

function resolveActiveProviderContext(parsed: HermesYamlConfig | null): {
    rawActiveProvider: string
    providerDisplayName: string
    normalizedActiveProvider: string
    activeRecord: NormalizedProviderRecord | null
    records: NormalizedProviderRecord[]
    knownProviderSlugs: Set<string>
} {
    const rawActiveProvider = typeof parsed?.model?.provider === 'string'
        ? parsed.model.provider.trim()
        : ''
    const normalizedActiveProvider = normalizeHermesCustomProvider(rawActiveProvider)
    const { records, knownProviderSlugs } = collectConfiguredProviders(parsed)

    let activeRecord: NormalizedProviderRecord | null = null
    if (rawActiveProvider) {
        activeRecord = records.find((record) =>
            record.key === rawActiveProvider
            || record.displayName.toLowerCase() === rawActiveProvider.toLowerCase()
            || (normalizedActiveProvider !== '' && record.slug === normalizedActiveProvider)
        ) ?? null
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
        providerDisplayName: activeRecord?.displayName ?? rawActiveProvider,
        normalizedActiveProvider,
        activeRecord,
        records,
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
        activeRecord,
        knownProviderSlugs
    } = resolveActiveProviderContext(parsed)

    const isNamedActiveProvider = Boolean(
        normalizedActiveProvider
        && normalizedActiveProvider !== 'custom'
        && ((activeRecord !== null && activeRecord.enabled) || (activeRecord === null && rawActiveProvider.toLowerCase().startsWith('custom:')))
    )

    if (current.toLowerCase().startsWith('custom:')) {
        const suffix = current.slice('custom:'.length).trim()
        if (suffix) {
            const colonIdx = suffix.indexOf(':')
            if (colonIdx > 0) {
                const rawPrefix = suffix.slice(0, colonIdx).trim()
                const candidateProvider = normalizeHermesCustomProvider(rawPrefix)
                const remainder = suffix.slice(colonIdx + 1).trim()
                if (candidateProvider && remainder) {
                    const canonicalQualified = `custom:${candidateProvider}:${remainder}`
                    // Preserve any already-qualified custom provider ID advertised by ACP
                    // (including legacy `custom_providers` and auth-pool endpoints) before
                    // considering default-provider qualification.
                    const matchedInCatalog = availableModels.find(
                        (entry) =>
                            entry.modelId.toLowerCase() === current.toLowerCase()
                            || entry.modelId.toLowerCase() === canonicalQualified.toLowerCase()
                    )
                    if (matchedInCatalog) {
                        return matchedInCatalog.modelId
                    }
                    if (knownProviderSlugs.has(candidateProvider)) {
                        return canonicalQualified
                    }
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

    const {
        providerDisplayName,
        normalizedActiveProvider,
        activeRecord,
        records
    } = resolveActiveProviderContext(parsed)

    const hasLiveAcpCatalog = Array.isArray(acpAvailableModels)
    if (
        !activeRecord
        || !activeRecord.enabled
        || (activeRecord.models.length === 0 && !(hasLiveAcpCatalog && activeRecord.modelsDiscovered))
    ) {
        return null
    }

    const activeNamedModelsLower = new Set<string>(
        activeRecord.models.map((entry) => entry.id.toLowerCase())
    )

    const acpModels = hasLiveAcpCatalog
        ? acpAvailableModels.filter((entry) => typeof entry.modelId === 'string' && entry.modelId.trim().length > 0)
        : []

    const result: HermesModelSummary[] = []
    const seenLower = new Set<string>()

    const acpHasProviderCatalogRows = (record: NormalizedProviderRecord): boolean => {
        if (!record.slug || record.slug === 'custom') {
            return acpModels.some((entry) => {
                const lower = entry.modelId.trim().toLowerCase()
                return lower.startsWith('custom:') && !lower.slice('custom:'.length).includes(':')
            })
        }
        const qualifiedPrefix = `custom:${record.slug}:`
        const barePrefix = `${record.slug}:`
        return acpModels.some((entry) => {
            const lower = entry.modelId.trim().toLowerCase()
            return lower.startsWith(qualifiedPrefix) || lower.startsWith(barePrefix)
        })
    }

    const shouldPreferLiveAcpCatalog = (record: NormalizedProviderRecord): boolean => {
        if (!hasLiveAcpCatalog) return false
        if (record.modelsDiscovered) return true
        // In Hermes v0.23+, an unpinned `models:` mapping (`discover_models !== false`)
        // stores per-model metadata rather than a static allowlist when live ACP rows exist.
        return record.hasModelMap && record.discoverModels && acpHasProviderCatalogRows(record)
    }

    const addProviderRecordModels = (record: NormalizedProviderRecord) => {
        if (!record.enabled || shouldPreferLiveAcpCatalog(record)) return
        for (const entry of record.models) {
            const acpMatch = findMatchingAcpModel(acpModels, record.key, entry.id)
                ?? (record.displayName !== record.key
                    ? findMatchingAcpModel(acpModels, record.displayName, entry.id)
                    : undefined)
            const modelId = canonicalizeAcpMatchedModelId(acpMatch, record.key, entry.id)
            const keyLower = modelId.toLowerCase()
            if (seenLower.has(keyLower)) continue
            seenLower.add(keyLower)
            result.push({
                modelId,
                name: acpMatch?.name?.trim() || entry.name || entry.id,
                description: acpMatch?.description?.trim() || `Provider: ${record.displayName}`
            })
        }
    }

    addProviderRecordModels(activeRecord)
    for (const record of records) {
        if (record === activeRecord || !record.enabled) continue
        addProviderRecordModels(record)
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
        const currentSlug = resolvedCurrent.toLowerCase().startsWith('custom:')
            ? resolvedCurrent.slice('custom:'.length).split(':')[0] ?? ''
            : ''
        const matchingProvider = records.find((record) => record.slug === currentSlug)
        const currentProviderLabel = matchingProvider?.displayName ?? providerDisplayName
        result.unshift({
            modelId: resolvedCurrent,
            name: displayModelName(resolvedCurrent, matchingProvider?.slug ?? normalizedActiveProvider),
            description: `Provider: ${currentProviderLabel} • current`
        })
    }

    return result.length > 0 ? result : null
}
