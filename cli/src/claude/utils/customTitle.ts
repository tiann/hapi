import type { ApiSessionClient } from '@/api/apiSession'
import { applySessionDisplayRename, normalizeSessionDisplayTitle } from '@/agent/sessionDisplayRename'

/** Title from a Claude Code `/rename` transcript record (`{"type":"custom-title","customTitle":…}`), or null. */
export function customTitleOf(entry: unknown): string | null {
    if (!entry || typeof entry !== 'object') return null
    const record = entry as { type?: unknown; customTitle?: unknown }
    return record.type === 'custom-title' ? normalizeSessionDisplayTitle(record.customTitle) : null
}

/**
 * Mirrors Claude Code `/rename` into HAPI's session name.
 *
 * Claude Code re-appends the same custom-title record on most turns, so only a
 * changed value counts as a rename; replaying every copy would undo renames made
 * in the web UI or via change_title.
 */
export class CustomTitleSync {
    private last: string | null = null

    constructor(private readonly client: Pick<ApiSessionClient, 'updateMetadata'>) {}

    /**
     * A title that was already in the transcript before HAPI was watching it.
     * Names the session only if it has no name yet, so a later web rename wins.
     */
    seed(title: string | null): void {
        // Once a title is known (e.g. after a mode switch), a differing one is a rename.
        if (this.last !== null) {
            this.observe(title)
            return
        }
        const normalized = normalizeSessionDisplayTitle(title)
        if (!normalized) return
        this.last = normalized
        this.client.updateMetadata((metadata) =>
            metadata.name?.trim() ? metadata : { ...metadata, name: normalized })
    }

    /** A title written while HAPI was watching: a rename when it changed. */
    observe(title: string | null): void {
        const normalized = normalizeSessionDisplayTitle(title)
        if (!normalized || normalized === this.last) return
        this.last = normalized
        applySessionDisplayRename(this.client, normalized)
    }
}
