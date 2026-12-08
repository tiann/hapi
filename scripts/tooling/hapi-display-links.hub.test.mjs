import { describe, expect, it } from 'bun:test'
import { resolveDisplayLinksHubBase } from './hapi-display-links-hub.mjs'

describe('resolveDisplayLinksHubBase', () => {
    it('uses HAPI_API_URL when set', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_API_URL: 'http://127.0.0.1:3006',
            HAPI_HOST: 'http://stale-hub.example:3999',
        })).toBe('http://127.0.0.1:3006')
    })

    it('ignores inherited HAPI_HOST when HAPI_API_URL is unset (CLI default hub)', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_HOST: 'http://stale-hub.example:3999',
        })).toBe('http://localhost:3006')
    })

    it('defaults to localhost when neither is set', () => {
        expect(resolveDisplayLinksHubBase({})).toBe('http://localhost:3006')
    })
})
