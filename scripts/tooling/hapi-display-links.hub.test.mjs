import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    resolveDisplayLinksCliToken,
    resolveDisplayLinksHapiHome,
    resolveDisplayLinksHubBase,
    resolveDisplayLinksOwningSessionId,
} from './hapi-display-links-hub.mjs'

describe('resolveDisplayLinksHapiHome', () => {
    it('preserves trailing whitespace in HAPI_HOME like the CLI (no trim)', () => {
        const home = '/tmp/hapi-home-with-trailing-space '
        expect(resolveDisplayLinksHapiHome({ HAPI_HOME: home })).toBe(home)
    })

    it('expands a leading ~ without trimming the rest of the path', () => {
        expect(resolveDisplayLinksHapiHome({ HAPI_HOME: '~/nested' })).toBe(join(homedir(), 'nested'))
    })
})

describe('resolveDisplayLinksHubBase', () => {
    it('uses HAPI_API_URL when set', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_API_URL: 'http://127.0.0.1:3006',
            HAPI_HOST: 'http://stale-hub.example:3999',
        }, { settingsPath: '/tmp/hapi-display-links-missing-settings.json' })).toBe('http://127.0.0.1:3006')
    })

    it('strips trailing whitespace and slashes from HAPI_API_URL (shared assert twin)', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_API_URL: '  http://127.0.0.1:3006///  ',
        }, { settingsPath: '/tmp/hapi-display-links-missing-settings.json' })).toBe('http://127.0.0.1:3006')
    })

    it('fails closed on whitespace-only HAPI_API_URL (no settings hub fallback)', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-hub-ws-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({
                apiUrl: 'http://127.0.0.1:4999',
            }))
            expect(() => resolveDisplayLinksHubBase({
                HAPI_API_URL: '   ',
            }, { settingsPath })).toThrow(/empty\/whitespace/)
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('fails closed on whitespace-only settings.apiUrl (no serverUrl fallthrough)', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-hub-settings-ws-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({
                apiUrl: '   ',
                serverUrl: 'http://127.0.0.1:4201',
            }))
            expect(() => resolveDisplayLinksHubBase({}, { settingsPath })).toThrow(/settings\.apiUrl/)
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('fails closed on invalid HAPI_API_URL (no settings hub fallback)', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-hub-bad-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({
                apiUrl: 'http://127.0.0.1:4999',
            }))
            expect(() => resolveDisplayLinksHubBase({
                HAPI_API_URL: 'not a url',
            }, { settingsPath })).toThrow(/not a valid URL/)
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('ignores inherited HAPI_HOST when HAPI_API_URL is unset (CLI default hub)', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_HOST: 'http://stale-hub.example:3999',
        }, { settingsPath: '/tmp/hapi-display-links-missing-settings.json' })).toBe('http://localhost:3006')
    })

    it('defaults to localhost when neither env nor settings provide a hub', () => {
        expect(resolveDisplayLinksHubBase({}, {
            settingsPath: '/tmp/hapi-display-links-missing-settings.json',
        })).toBe('http://localhost:3006')
    })

    it('reads settings.apiUrl when HAPI_API_URL is unset', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-hub-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({
                apiUrl: 'http://127.0.0.1:4100',
                serverUrl: 'http://127.0.0.1:4099',
            }))
            expect(resolveDisplayLinksHubBase({
                HAPI_HOST: 'http://stale-hub.example:3999',
            }, { settingsPath })).toBe('http://127.0.0.1:4100')
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('falls back to legacy settings.serverUrl', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-hub-legacy-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({
                serverUrl: 'http://127.0.0.1:4200',
            }))
            expect(resolveDisplayLinksHubBase({}, { settingsPath })).toBe('http://127.0.0.1:4200')
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('ignores inherited HAPI_SETTINGS and reads hub from HAPI_HOME like the CLI', () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-display-links-hub-home-'))
        try {
            writeFileSync(join(home, 'settings.json'), JSON.stringify({
                apiUrl: 'http://127.0.0.1:4300',
            }))
            const staleSettings = join(home, 'stale-helper-settings.json')
            writeFileSync(staleSettings, JSON.stringify({
                apiUrl: 'http://stale-hub.example:3999',
            }))
            expect(resolveDisplayLinksHubBase({
                HAPI_HOME: home,
                HAPI_SETTINGS: staleSettings,
                HAPI_HOST: 'http://also-stale.example:3998',
            })).toBe('http://127.0.0.1:4300')
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })
})

describe('resolveDisplayLinksCliToken', () => {
    it('uses non-empty CLI_API_TOKEN over settings', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-token-env-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({ cliApiToken: 'from-settings' }))
            expect(resolveDisplayLinksCliToken({
                CLI_API_TOKEN: 'from-env',
            }, { settingsPath })).toBe('from-env')
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('falls back to settings when CLI_API_TOKEN is empty (initializeToken parity)', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-display-links-token-empty-'))
        try {
            const settingsPath = join(root, 'settings.json')
            writeFileSync(settingsPath, JSON.stringify({ cliApiToken: 'from-settings' }))
            expect(resolveDisplayLinksCliToken({
                CLI_API_TOKEN: '',
            }, { settingsPath })).toBe('from-settings')
            expect(resolveDisplayLinksCliToken({
                CLI_API_TOKEN: '   ',
            }, { settingsPath })).toBe('from-settings')
        } finally {
            rmSync(root, { recursive: true, force: true })
        }
    })

    it('returns null when env and settings both lack a token', () => {
        expect(resolveDisplayLinksCliToken({
            CLI_API_TOKEN: '',
        }, { settingsPath: '/tmp/hapi-display-links-missing-settings.json' })).toBeNull()
    })
})

describe('resolveDisplayLinksOwningSessionId', () => {
    it('prefers Cursor origin and does not fall through to worker-row HAPI_SESSION_ID', () => {
        expect(resolveDisplayLinksOwningSessionId({
            HAPI_CURSOR_ORIGIN_SESSION_ID: 'chat-row-uuid',
            HAPI_SESSION_ID: 'worker-row-uuid',
        })).toBe('chat-row-uuid')
    })

    it('uses HAPI_SESSION_ID only when origin is unset', () => {
        expect(resolveDisplayLinksOwningSessionId({
            HAPI_SESSION_ID: 'chat-row-uuid',
        })).toBe('chat-row-uuid')
        expect(resolveDisplayLinksOwningSessionId({})).toBe('')
    })
})
