import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveDisplayLinksHubBase } from './hapi-display-links-hub.mjs'

describe('resolveDisplayLinksHubBase', () => {
    it('uses HAPI_API_URL when set', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_API_URL: 'http://127.0.0.1:3006',
            HAPI_HOST: 'http://stale-hub.example:3999',
        }, { settingsPath: '/tmp/hapi-display-links-missing-settings.json' })).toBe('http://127.0.0.1:3006')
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
})
