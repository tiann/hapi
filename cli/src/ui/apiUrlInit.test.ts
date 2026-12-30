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

    it('keeps a .localhost hub quiet only when no proxy can take it', () => {
        const saved = {
            HTTP_PROXY: process.env.HTTP_PROXY,
            ALL_PROXY: process.env.ALL_PROXY,
            NO_PROXY: process.env.NO_PROXY
        }
        process.env.HTTP_PROXY = 'http://proxy.corp.example:3128'
        delete process.env.ALL_PROXY
        try {
            process.env.NO_PROXY = '*'
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(false)
            // Per-entry bypass matching is the transport's job, not ours: a
            // specific entry still warns rather than risk hiding an exposure.
            process.env.NO_PROXY = 'localhost,.localhost,example.internal'
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('treats ALL_PROXY as a proxy that can carry the token', () => {
        const saved = {
            HTTP_PROXY: process.env.HTTP_PROXY,
            HTTPS_PROXY: process.env.HTTPS_PROXY,
            ALL_PROXY: process.env.ALL_PROXY,
            NO_PROXY: process.env.NO_PROXY
        }
        delete process.env.HTTP_PROXY
        delete process.env.HTTPS_PROXY
        delete process.env.NO_PROXY
        process.env.ALL_PROXY = 'http://proxy.corp.example:3128'
        try {
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
        } finally {
            for (const [key, value] of Object.entries(saved)) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    })

    it('does not trust a .localhost subdomain once a proxy is configured', () => {
        const savedProxy = process.env.HTTP_PROXY
        const savedNoProxy = process.env.NO_PROXY
        const savedNoProxyLower = process.env.no_proxy
        process.env.HTTP_PROXY = 'http://proxy.corp.example:3128'
        delete process.env.NO_PROXY
        delete process.env.no_proxy
        try {
            // The CLI only bypasses the proxy for localhost and the loopback IPs.
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
            expect(sendsTokenCleartext('http://localhost:3006')).toBe(false)
        } finally {
            if (savedProxy === undefined) delete process.env.HTTP_PROXY
            else process.env.HTTP_PROXY = savedProxy
            if (savedNoProxy === undefined) delete process.env.NO_PROXY
            else process.env.NO_PROXY = savedNoProxy
            if (savedNoProxyLower === undefined) delete process.env.no_proxy
            else process.env.no_proxy = savedNoProxyLower
        }
    })

    it('keeps the loopback bypass the CLI installs from hiding a subdomain', () => {
        const savedProxy = process.env.HTTP_PROXY
        const savedNoProxy = process.env.NO_PROXY
        process.env.HTTP_PROXY = 'http://proxy.corp.example:3128'
        process.env.NO_PROXY = 'localhost,127.0.0.1,::1'
        try {
            // The CLI adds these entries at startup; they do not cover subdomains,
            // so a proxied request to hub.localhost must still warn.
            expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
            expect(sendsTokenCleartext('http://localhost:3006')).toBe(false)
        } finally {
            if (savedProxy === undefined) delete process.env.HTTP_PROXY
            else process.env.HTTP_PROXY = savedProxy
            if (savedNoProxy === undefined) delete process.env.NO_PROXY
            else process.env.NO_PROXY = savedNoProxy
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
