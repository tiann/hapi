import { describe, expect, it } from 'vitest'
import { sendsTokenCleartext, warnIfTokenSentCleartext } from './apiUrlInit'

describe('sendsTokenCleartext', () => {
    it('keeps loopback http quiet', () => {
        expect(sendsTokenCleartext('http://localhost:3006')).toBe(false)
        expect(sendsTokenCleartext('http://127.0.0.1:3006')).toBe(false)
        expect(sendsTokenCleartext('http://[::1]:3006')).toBe(false)
        expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(false)
    })

    it('flags plain http to another host', () => {
        expect(sendsTokenCleartext('http://example.com')).toBe(true)
        expect(sendsTokenCleartext('http://192.168.1.20:3006')).toBe(true)
    })

    it('stays quiet for https and unparsable values', () => {
        expect(sendsTokenCleartext('https://example.com')).toBe(false)
        expect(sendsTokenCleartext('not a url')).toBe(false)
        expect(sendsTokenCleartext('')).toBe(false)
    })
})

describe('warnIfTokenSentCleartext', () => {
    it('warns once with the host and mentions https', () => {
        const lines: string[] = []
        expect(warnIfTokenSentCleartext('http://example.com:8080', (m) => lines.push(m))).toBe(true)
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('example.com:8080')
        expect(lines[0]).toContain('https')
    })

    it('does not warn for loopback', () => {
        const lines: string[] = []
        expect(warnIfTokenSentCleartext('http://localhost:3006', (m) => lines.push(m))).toBe(false)
        expect(lines).toHaveLength(0)
    })
})

describe('warnIfTokenSentCleartext destinations', () => {
    it('announces each destination once per process', () => {
        const lines: string[] = []
        const seen = new Set<string>()
        const log = (m: string) => lines.push(m)
        expect(warnIfTokenSentCleartext('http://a.invalid:3006', log, seen)).toBe(true)
        expect(warnIfTokenSentCleartext('http://a.invalid:3006', log, seen)).toBe(false)
        expect(warnIfTokenSentCleartext('http://b.invalid:3006', log, seen)).toBe(true)
        expect(lines).toHaveLength(2)
        expect(lines[0]).toContain('a.invalid:3006')
        expect(lines[1]).toContain('b.invalid:3006')
    })
})
