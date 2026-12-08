import { describe, expect, it } from 'bun:test'
import { resolveDisplayLinksHubBase } from './hapi-display-links-hub.mjs'

describe('resolveDisplayLinksHubBase', () => {
    it('prefers HAPI_API_URL when both API URL and HAPI_HOST are set', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_API_URL: 'http://127.0.0.1:3006',
            HAPI_HOST: 'http://stale-hub.example:3999',
        })).toBe('http://127.0.0.1:3006')
    })

    it('falls back to HAPI_HOST when HAPI_API_URL is unset', () => {
        expect(resolveDisplayLinksHubBase({
            HAPI_HOST: 'http://127.0.0.1:3010',
        })).toBe('http://127.0.0.1:3010')
    })

    it('defaults to localhost when neither is set', () => {
        expect(resolveDisplayLinksHubBase({})).toBe('http://localhost:3006')
    })
})
