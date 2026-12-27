import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { CHAT_SHORTCUTS_STORAGE_KEY, DEFAULT_CHAT_SHORTCUTS } from './chatShortcuts'
import { exportSettings, importSettings, SETTINGS_STORAGE_KEYS } from './settingsTransfer'

/**
 * `hapi*` literals in storage code that are NOT settings: data, drafts, history,
 * per-session/per-path UI state, last-used values, dismissals, device-bound
 * state, credentials, trust grants, and event names.
 */
const NOT_SETTINGS_KEYS = new Set([
    // Credentials, hub, device-bound state
    'hapi_access_token::',
    'hapi_passkey_session::',
    'hapi_hub_url',
    'hapi.push.disabled',
    'hapi.push.vapidKey',
    'hapi-sidebar-width',
    'hapi-static-',
    'hapi:static-cache-version',
    'hapi:hub-web-build',
    // Trust grant: an imported file must not be able to allow link schemes
    'hapi-allowed-schemes',
    // Data, drafts, history, last-used values
    'hapi.codexImportedSessions',
    'hapi.sessionReadState.v1:',
    'hapi.scratchlist.v1.',
    'hapi-recent-skills',
    'hapi:recentPaths',
    'hapi:lastMachineId',
    'hapi:newSession:agent',
    'hapi:newSession:yolo',
    'hapi:newSession:launchSettings:v1',
    'hapi-share-transfers',
    'hapi:composer-drafts',
    'hapi:ask-user-question-drafts',
    'hapi:new-session-form-draft',
    'hapi:queued-edit-recovery',
    'hapi:message-window:v2:',
    // Transient UI state and filters
    'hapi.closed-projects.v1:',
    'hapi.open-session-groups.v1:',
    'hapi.dissolve-unconfirmed.v1:',
    'hapi-dir-scroll-',
    'hapi-dir-expanded-',
    'hapi-file-candidate',
    'hapi-files-tab',
    'hapi-mention-inactive-collapsed',
    'hapi-session-list-machine-filter',
    'hapi.scratchlist-collapsed.v1.',
    'hapi-share-preview-fullscreen',
    // Onboarding and dismissals
    'hapi.nativeAppPromo.v1',
    'hapi.fue.v1.',
    'hapi.fue.v1.scratchlist-toggle',
    'hapi-voice-context-notice',
    'hapi.scratchlist.v2.banner-dismissed.',
    'hapi.scratchlist.v2.migrated.',
    // Not storage keys: CSS class names
    'hapi-share-export-root',
    'hapi-share-hidden-content-spacer',
    'hapi-share-preview-root',
    'hapi-share-preview-scroll',
    // Not storage keys: event names and the export file format tag
    'hapi-web-settings',
    'hapi-chat-shortcuts-change',
    'hapi-color-theme-change',
    'hapi-composer-toolbar-layout-change',
    'hapi-session-preview-limit-changed',
    'hapi-tool-card-display-mode-change',
    'hapi-transcription-providers-refresh',
    'hapi-voice-backends-refresh',
    'hapi-voice-input-change',
    'hapi.push.subscriptionChanged',
    'hapi.sessionReadState.changed',
    'hapi:codex-imported-sessions-updated',
    // Share preview DOM classes, not storage keys.
    'hapi-share-preview-fullscreen',
    'hapi-share-hidden-content-spacer',
    'hapi-share-export-root',
    'hapi-share-preview-scroll',
    'hapi-share-preview-root',
])

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) return entry.name === 'test' ? [] : sourceFiles(path)
        return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : []
    })
}

describe('SETTINGS_STORAGE_KEYS', () => {
    it('classifies every hapi storage key as setting or not', () => {
        const roots = [resolve(__dirname, '..'), resolve(__dirname, '../../../shared/src')]
        const found = new Set<string>()
        for (const file of roots.flatMap(sourceFiles)) {
            const source = readFileSync(file, 'utf8')
            if (!/localStorage|STORAGE_KEY/.test(source)) continue
            for (const match of source.matchAll(/['"`](hapi[-._:][\w.:-]*)/g)) found.add(match[1])
        }
        const settings = new Set(SETTINGS_STORAGE_KEYS)
        const unclassified = [...found].filter((key) => !settings.has(key) && !NOT_SETTINGS_KEYS.has(key))
        expect(unclassified, 'Add new keys to SETTINGS_STORAGE_KEYS (settingsTransfer.ts) or NOT_SETTINGS_KEYS (this file)').toEqual([])
        expect(SETTINGS_STORAGE_KEYS.filter((key) => NOT_SETTINGS_KEYS.has(key))).toEqual([])
        expect(SETTINGS_STORAGE_KEYS.filter((key) => !found.has(key)), 'Stale settings keys').toEqual([])
    })
})

describe('settings export/import', () => {
    beforeEach(() => localStorage.clear())

    it('round-trips settings and ignores everything else', () => {
        localStorage.setItem('hapi-appearance', 'dark')
        localStorage.setItem('hapi-machine-labels', '{"m1":"Laptop"}')
        localStorage.setItem('hapi_access_token::https://hub', 'secret')
        localStorage.setItem('hapi_passkey_session::https://hub', 'secret')
        const file = exportSettings()
        expect(file.settings).toEqual({ 'hapi-appearance': 'dark', 'hapi-machine-labels': '{"m1":"Laptop"}' })

        localStorage.clear()
        localStorage.setItem('hapi-font-scale', '1.2')
        localStorage.setItem('hapi-tool-grouping-mode', 'classified') // legacy fallback must not survive import
        expect(importSettings(JSON.stringify({
            ...file,
            settings: { ...file.settings, 'hapi_hub_url': 'https://evil', 'hapi-lang': 42 },
        }))).toBe(2)
        expect(localStorage.getItem('hapi-appearance')).toBe('dark')
        expect(localStorage.getItem('hapi-machine-labels')).toBe('{"m1":"Laptop"}')
        expect(localStorage.getItem('hapi-font-scale')).toBeNull()
        expect(localStorage.getItem('hapi-tool-grouping-mode')).toBeNull()
        expect(localStorage.getItem('hapi_hub_url')).toBeNull()
        expect(localStorage.getItem('hapi-lang')).toBeNull()
    })

    it('rejects files that are not settings exports without touching storage', () => {
        localStorage.setItem('hapi-appearance', 'dark')
        expect(() => importSettings('{"settings":{}}')).toThrow()
        expect(() => importSettings('{"format":"hapi-web-settings","version":1,"settings":[]}')).toThrow()
        expect(() => importSettings('{"format":"hapi-web-settings","version":2,"settings":{}}')).toThrow()
        expect(() => importSettings('not json')).toThrow()
        expect(localStorage.getItem('hapi-appearance')).toBe('dark')
    })

    it('round-trips the online machine filter and clears it for older exports', () => {
        const key = 'hapi-session-list-online-machines-only'
        const previous = exportSettings()
        localStorage.setItem(key, 'true')
        const enabled = exportSettings()
        localStorage.clear()
        importSettings(JSON.stringify(enabled))
        expect(localStorage.getItem(key)).toBe('true')
        importSettings(JSON.stringify(previous))
        expect(localStorage.getItem(key)).toBeNull()
    })

    it('round-trips custom chat shortcuts', () => {
        const shortcuts = JSON.stringify({ ...DEFAULT_CHAT_SHORTCUTS, permission: null, effort: 'shift+Tab' })
        localStorage.setItem(CHAT_SHORTCUTS_STORAGE_KEY, shortcuts)
        const file = exportSettings()
        expect(file.settings[CHAT_SHORTCUTS_STORAGE_KEY]).toBe(shortcuts)

        localStorage.clear()
        expect(importSettings(JSON.stringify(file))).toBe(1)
        expect(localStorage.getItem(CHAT_SHORTCUTS_STORAGE_KEY)).toBe(shortcuts)
    })
})
