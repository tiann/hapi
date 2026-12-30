import { describe, expect, it } from 'vitest'
import { sendsTokenCleartext, setCleartextWarningSink, warnIfTokenSentCleartext } from './apiUrlInit'

describe('sendsTokenCleartext', () => {
    it('keeps loopback http quiet', () => {
        const saved = { ...process.env }
        delete process.env.HTTP_PROXY
        delete process.env.http_proxy
        delete process.env.HTTPS_PROXY
        delete process.env.https_proxy
        try {
            expect(sendsTokenCleartext('http://localhost:3006')).toBe(false)
            expect(sendsTokenCleartext('http://127.0.0.1:3006')).toBe(false)
            expect(sendsTokenCleartext('http://[::1]:3006')).toBe(false)
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(false)
        } finally {
            process.env = saved
        }
    })

    it('keeps a .localhost hub quiet when NO_PROXY bypasses the proxy', () => {
        const savedProxy = process.env.HTTP_PROXY
        const savedNoProxy = process.env.NO_PROXY
        process.env.HTTP_PROXY = 'http://proxy.corp.example:3128'
        try {
            process.env.NO_PROXY = '*'
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(false)
            process.env.NO_PROXY = 'localhost,.localhost,example.internal'
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(false)
            process.env.NO_PROXY = 'other.internal'
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
        } finally {
            if (savedProxy === undefined) delete process.env.HTTP_PROXY
            else process.env.HTTP_PROXY = savedProxy
            if (savedNoProxy === undefined) delete process.env.NO_PROXY
            else process.env.NO_PROXY = savedNoProxy
        }
    })

    it('does not trust a .localhost subdomain once a proxy is configured', () => {
        const saved = process.env.HTTP_PROXY
        process.env.HTTP_PROXY = 'http://proxy.corp.example:3128'
        try {
            // The CLI only bypasses the proxy for localhost and the loopback IPs.
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
            expect(sendsTokenCleartext('http://localhost:3006')).toBe(false)
        } finally {
            if (saved === undefined) delete process.env.HTTP_PROXY
            else process.env.HTTP_PROXY = saved
        }
    })

    it('flags plain http to another host', () => {
        expect(sendsTokenCleartext('http://example.com')).toBe(true)
        expect(sendsTokenCleartext('http://192.168.1.20:3006')).toBe(true)
    })

    it('treats a remote plain WebSocket as cleartext', () => {
        expect(sendsTokenCleartext('ws://example.com:3006')).toBe(true)
        expect(sendsTokenCleartext('ws://127.0.0.1:3006')).toBe(false)
        expect(sendsTokenCleartext('wss://example.com:3006')).toBe(false)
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

describe('cleartext warning sink', () => {
    it('routes warnings to the installed sink', () => {
        const lines: string[] = []
        setCleartextWarningSink((message) => lines.push(message))
        try {
            expect(warnIfTokenSentCleartext('ws://sink-test.invalid:3006', undefined, new Set<string>())).toBe(true)
            expect(lines).toHaveLength(1)
            expect(lines[0]).toContain('plain ws')
            expect(lines[0]).toContain('wss')
        } finally {
            setCleartextWarningSink((message) => console.warn(message))
        }
    })
})
