import {
    getCodexModelFamilyLabel,
    isCodexModelFamilySelector,
    listCodexModelFamilies,
    resolveCodexModelFamily
} from '@hapi/protocol'
import type { CodexModelSummary } from '@/types/api'

type Translate = (key: string) => string

/** Import-only picker value: leave the conversation on the model its transcript records. */
export const KEEP_IMPORTED_MODEL = 'import:keep-model'

/** The catalog model a launch choice stands for: a family's current version, otherwise the choice itself. */
export function resolveCodexLaunchChoice(choice: string, catalog: readonly CodexModelSummary[]): string {
    return resolveCodexModelFamily(choice, catalog)?.id ?? choice
}

/**
 * Create-session model options for Codex (`auto` = Follow CLI): families that
 * follow new versions, then exact versions. A selection the catalog cannot
 * match stays selectable and says so, so the form never silently replaces it.
 *
 * Families are for new sessions, so an import offers the conversation's own
 * model in their place.
 */
export function getCodexLaunchModelOptions(
    catalog: readonly CodexModelSummary[],
    selected: string,
    t: Translate,
    isImport = false
): Array<{ value: string; label: string }> {
    const latest = (selector: string) => `${getCodexModelFamilyLabel(selector)} · ${t('modelPolicy.latest')}`
    const pinned = (label: string) => `${label} · ${t('modelPolicy.pinned')}`
    const options = [
        ...(isImport
            ? [{ value: KEEP_IMPORTED_MODEL, label: t('newSession.model.keepImported') }]
            : listCodexModelFamilies(catalog).map(({ selector, model }) => ({
                value: selector,
                label: `${latest(selector)} → ${model.displayName}`
            }))),
        ...catalog.map((model) => ({ value: model.id, label: pinned(model.displayName) }))
    ]
    if (selected !== 'auto' && !options.some((option) => option.value === selected)) {
        const isFamily = isCodexModelFamilySelector(selected)
        const label = isFamily ? latest(selected) : pinned(selected)
        const reason = t(isFamily ? 'modelPolicy.noMatch' : 'newSession.claudeModel.notListed')
        options.unshift({ value: selected, label: catalog.length > 0 ? `${label} (${reason})` : label })
    }
    return [{ value: 'auto', label: t('modelPolicy.followCli') }, ...options]
}
