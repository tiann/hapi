import type { CodexModelSummary } from './apiTypes'

/**
 * Codex has no family aliases, only versioned ids, so HAPI stores a family as
 * `latest:<family>` and the runner that launches the session picks the version.
 * Only families known to be product lines are listed: other `gpt-<version>-<word>`
 * ids use the same position for variants (`mini`, `codex`, `preview`).
 */
export const CODEX_MODEL_FAMILY_LABELS = {
    astra: 'Astra',
    sol: 'Sol',
    terra: 'Terra',
    luna: 'Luna'
} as const

type CodexModelFamily = keyof typeof CODEX_MODEL_FAMILY_LABELS
type CatalogModel = Pick<CodexModelSummary, 'id' | 'displayName'>

const SELECTOR_PREFIX = 'latest:'
// Two digits per component, so a dated snapshot id is not read as a huge version.
const VERSIONED_ID = /^gpt-(\d{1,2}(?:\.\d{1,2})*)-([a-z]+)$/

export function isCodexModelFamilySelector(model: string | null | undefined): model is string {
    return model?.trim().startsWith(SELECTOR_PREFIX) ?? false
}

export function getCodexModelFamilyLabel(selector: string): string {
    const family = selector.trim().slice(SELECTOR_PREFIX.length)
    return Object.hasOwn(CODEX_MODEL_FAMILY_LABELS, family) ? CODEX_MODEL_FAMILY_LABELS[family as CodexModelFamily] : family
}

function parseStableVersion(model: CatalogModel, family: string): number[] | null {
    const match = VERSIONED_ID.exec(model.id)
    if (!match || match[2] !== family) return null
    // A name that says more than the id ("GPT-7-Astra Preview") marks a variant the id does not show.
    if (model.displayName.trim().toLowerCase().replace(/\s+/g, '-') !== model.id) return null
    return match[1]!.split('.').map(Number)
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
        const difference = (a[i] ?? 0) - (b[i] ?? 0)
        if (difference !== 0) return difference
    }
    return 0
}

/** The newest stable catalog model of the selected family, or null when the catalog has none. */
export function resolveCodexModelFamily<T extends CatalogModel>(selector: string, catalog: readonly T[]): T | null {
    const family = selector.trim().slice(SELECTOR_PREFIX.length)
    if (!isCodexModelFamilySelector(selector) || !Object.hasOwn(CODEX_MODEL_FAMILY_LABELS, family)) return null

    let newest: { model: T; version: number[] } | null = null
    for (const model of catalog) {
        const version = parseStableVersion(model, family)
        if (version && (!newest || compareVersions(version, newest.version) > 0)) {
            newest = { model, version }
        }
    }
    return newest?.model ?? null
}

/** Families the catalog can currently resolve, with the model each one resolves to. */
export function listCodexModelFamilies<T extends CatalogModel>(catalog: readonly T[]): Array<{ selector: string; model: T }> {
    return Object.keys(CODEX_MODEL_FAMILY_LABELS).flatMap((family) => {
        const selector = `${SELECTOR_PREFIX}${family}`
        const model = resolveCodexModelFamily(selector, catalog)
        return model ? [{ selector, model }] : []
    })
}
