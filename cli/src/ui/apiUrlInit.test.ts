import { describe, expect, it } from 'vitest'
import { cleartextRedirectGuard, sendsTokenCleartext, setCleartextWarningSink, warnIfTokenSentCleartext } from './apiUrlInit'
const PROXY_VARS = [
    'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy',
    'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'
] as const

/** Run `fn` with only the given proxy variables set; restore the rest after. */
function withProxyEnv(values: Partial<Record<(typeof PROXY_VARS)[number], string>>, fn: () => void): void {
    const saved = new Map<string, string | undefined>()
    for (const key of PROXY_VARS) {
        saved.set(key, process.env[key])
        delete process.env[key]
    }
    for (const [key, value] of Object.entries(values)) {
        if (value !== undefined) process.env[key] = value
    }
    try {
        fn()
    } finally {
        for (const key of PROXY_VARS) {
            const value = saved.get(key)
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
}


describe('sendsTokenCleartext', () => {
    it('keeps the loopback hosts the CLI bypasses quiet', () => {
        const env = {}
        expect(sendsTokenCleartext('http://localhost:3006', env)).toBe(false)
        expect(sendsTokenCleartext('http://127.0.0.1:3006', env)).toBe(false)
        expect(sendsTokenCleartext('http://[::1]:3006', env)).toBe(false)
    })

    it('does not fall back past a whitespace-only lowercase value', () => {
        // The transports take the nonempty whitespace list, which matches no
        // host, so the request can reach the proxy even with NO_PROXY=*.
        expect(sendsTokenCleartext('http://localhost:3006', {
            HTTP_PROXY: 'http://proxy.corp.example:3128',
            NO_PROXY: '*',
            no_proxy: '   '
        })).toBe(true)
    })

    it('honors the uppercase bypass when the lowercase value is empty', () => {
        // Both transports fall back to the uppercase list when the lowercase
        // value is empty, so loopback stays direct. A plain object keeps both
        // spellings distinct on case-insensitive Windows environments.
        expect(sendsTokenCleartext('http://localhost:3006', {
            HTTP_PROXY: 'http://proxy.corp.example:3128',
            NO_PROXY: '*',
            no_proxy: ''
        })).toBe(false)
    })

    it('ignores a proxy that does not apply to the request scheme', () => {
        // Only HTTPS_PROXY is set, so an http loopback request goes direct.
        expect(sendsTokenCleartext('http://localhost:3006', {
            HTTPS_PROXY: 'http://proxy.corp.example:3128'
        })).toBe(false)
        expect(sendsTokenCleartext('http://localhost:3006', {
            HTTPS_PROXY: 'http://proxy.corp.example:3128',
            HTTP_PROXY: 'http://proxy.corp.example:3128'
        })).toBe(true)
    })

    it('warns for loopback the effective bypass does not cover', () => {
        // Startup's wildcard shortcut can leave the lowercase list (the one the
        // transport reads) without loopback, so the request can reach a proxy.
        expect(sendsTokenCleartext('http://localhost:3006', {
            HTTP_PROXY: 'http://proxy.corp.example:3128',
            NO_PROXY: '*',
            no_proxy: 'internal.example'
        })).toBe(true)
        expect(sendsTokenCleartext('http://localhost:3006', {
            HTTP_PROXY: 'http://proxy.corp.example:3128',
            NO_PROXY: '*',
            no_proxy: 'localhost,internal.example'
        })).toBe(false)
    })

    it('warns for a .localhost subdomain instead of modelling proxy routing', () => {
        // Proxy precedence and NO_PROXY matching belong to the transport; this
        // helper only exempts the hosts the CLI keeps off any proxy.
        expect(sendsTokenCleartext('http://hub.localhost:3006')).toBe(true)
    })

    it('flags plain http to another host', () => {
        expect(sendsTokenCleartext('http://example.com')).toBe(true)
        expect(sendsTokenCleartext('http://192.168.1.20:3006')).toBe(true)
    })

    it('treats a remote plain WebSocket as cleartext', () => {
        const env = {}
        expect(sendsTokenCleartext('ws://example.com:3006', env)).toBe(true)
        expect(sendsTokenCleartext('ws://127.0.0.1:3006', env)).toBe(false)
        expect(sendsTokenCleartext('wss://example.com:3006', env)).toBe(false)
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
        withProxyEnv({}, () => {
            const lines: string[] = []
            expect(warnIfTokenSentCleartext('http://localhost:3006', (m) => lines.push(m))).toBe(false)
            expect(lines).toHaveLength(0)
        })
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

describe('cleartextRedirectGuard', () => {
    it('warns when a redirect target is a remote plain-http URL', () => {
        const lines: string[] = []
        const guard = cleartextRedirectGuard((message) => lines.push(message))
        guard({ href: 'http://redirect-target.invalid:3006/api/auth' })
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('redirect-target.invalid:3006')
    })

    it('stays quiet for an https redirect and for loopback', () => {
        const lines: string[] = []
        const guard = cleartextRedirectGuard((message) => lines.push(message))
        withProxyEnv({}, () => {
            guard({ href: 'https://hub.example.com/api/auth' })
            guard({ href: 'http://127.0.0.1:3006/api/auth' })
        })
        expect(lines).toHaveLength(0)
    })

    it('skips a redirect that rewrites the POST into a bodyless GET', () => {
        // 301/302/303 drop the body, so no token crosses to the new target.
        const lines: string[] = []
        const guard = cleartextRedirectGuard((message) => lines.push(message))
        guard({ href: 'http://redirect-get.invalid:3006/login', method: 'GET' })
        expect(lines).toHaveLength(0)
    })

    it('warns for a method-preserving POST redirect', () => {
        const lines: string[] = []
        const guard = cleartextRedirectGuard((message) => lines.push(message))
        guard({ href: 'http://redirect-post.invalid:3006/api/auth', method: 'POST' })
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('redirect-post.invalid:3006')
    })

    it('builds the target from follow-redirects options when href is absent', () => {
        const lines: string[] = []
        const guard = cleartextRedirectGuard((message) => lines.push(message))
        guard({ protocol: 'http:', host: 'built-from-parts.invalid:3006', path: '/api/auth' })
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain('built-from-parts.invalid:3006')
    })
})
