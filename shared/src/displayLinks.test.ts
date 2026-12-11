import { describe, expect, it } from 'bun:test'
import {
    assertValidDisplayLinksHubUrl,
    buildDisplayLinksPayload,
    buildDisplayLinksToolName,
    isDisplayableHttpHref,
    parseDisplayLinksInput,
    parseDisplayLinksToolInput,
    assertBoundDisplayLinksSession,
    redactDisplayLinksToolInput,
    isDisplayLinksToolName,
    isHapiDisplayLinksToolName,
    shouldRedactDisplayLinksToolInput,
    safeParseDisplayLinksInput,
    MAX_DISPLAY_LINKS,
    MAX_DISPLAY_LINK_HREF_LENGTH,
    MAX_DISPLAY_LINK_TITLE_LENGTH,
    MAX_DISPLAY_LINKS_REQUEST_BODY_BYTES,
    parseDisplayLink,
    stripDisplayLinkHrefPadding,
    truncateDisplayLinkTitle,
} from './displayLinks'

describe('assertValidDisplayLinksHubUrl', () => {
    it('returns trimmed http(s) bases without trailing slashes', () => {
        expect(assertValidDisplayLinksHubUrl('  http://127.0.0.1:3006  ', 'hub')).toBe(
            'http://127.0.0.1:3006',
        )
        expect(assertValidDisplayLinksHubUrl('https://hub.example/', 'hub')).toBe(
            'https://hub.example',
        )
        expect(assertValidDisplayLinksHubUrl('http://127.0.0.1:3006///', 'hub')).toBe(
            'http://127.0.0.1:3006',
        )
        expect(assertValidDisplayLinksHubUrl('  https://hub.example/hapi/  ', 'hub')).toBe(
            'https://hub.example/hapi',
        )
    })

    it('rejects blank, unparseable, and non-http(s)', () => {
        expect(() => assertValidDisplayLinksHubUrl('', 'HAPI_API_URL')).toThrow(/empty\/whitespace/)
        expect(() => assertValidDisplayLinksHubUrl('   ', 'HAPI_API_URL')).toThrow(/empty\/whitespace/)
        expect(() => assertValidDisplayLinksHubUrl('not a url', 'hub')).toThrow(/not a valid URL/)
        expect(() => assertValidDisplayLinksHubUrl('ftp://files.example', 'hub')).toThrow(/must be http\(s\)/)
        expect(() => assertValidDisplayLinksHubUrl(null, 'hub')).toThrow(/empty\/whitespace/)
    })
})

describe('isDisplayableHttpHref', () => {
    it('accepts a landmine URL built by concatenation without rewriting bytes', () => {
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        expect(href).toBe('https://github.com/tiann/hapi/issues/1516')
        expect(isDisplayableHttpHref(href)).toBe(true)
    })

    it('accepts http and https', () => {
        expect(isDisplayableHttpHref('https://hapi-gc-oos.forest-adder.ts.net/sessions/abc')).toBe(true)
        expect(isDisplayableHttpHref('http://example.com/path')).toBe(true)
    })

    it('accepts paths with unescaped spaces (web URL parity)', () => {
        expect(isDisplayableHttpHref('https://example.com/report Q3.pdf')).toBe(true)
    })

    it('rejects unencoded path brackets (web vs Foundation diverge)', () => {
        expect(isDisplayableHttpHref('https://example.com/reports/[draft].pdf')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/reports/%5Bdraft%5D.pdf')).toBe(true)
    })

    it('accepts bracketed IPv6 hosts while still rejecting path brackets', () => {
        expect(isDisplayableHttpHref('http://[2001:db8::1]:3000/report')).toBe(true)
        expect(isDisplayableHttpHref('http://[::1]/')).toBe(true)
        expect(isDisplayableHttpHref('http://[2001:db8::1]:3000/reports/[draft].pdf')).toBe(false)
        expect(isDisplayableHttpHref('http://[not-ipv6]/x')).toBe(false)
    })

    it.each([
        'javascript:alert(1)',
        'data:text/html,xss',
        'vbscript:msgbox(1)',
        'file:///tmp/secret',
        'mailto:ops@example.com',
        '/relative/path',
        'not a url',
        '',
        // Same-scheme relatives: WHATWG parses without a host; browsers resolve
        // under the HAPI origin and 404 instead of opening the intended site.
        'https:example.com/report',
        'http:example.com/path',
        'https:/example.com/report',
    ])('rejects %s', (href) => {
        expect(isDisplayableHttpHref(href)).toBe(false)
    })

    it('rejects encoded javascript bypasses', () => {
        expect(isDisplayableHttpHref('javascript%3Aalert(1)')).toBe(false)
        expect(isDisplayableHttpHref('jav%61script:alert(1)')).toBe(false)
    })

    it('rejects ASCII controls (tab-in-port WHATWG/Android divergence)', () => {
        expect(isDisplayableHttpHref('https://example.com:8\t0/path')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/a\nb')).toBe(false)
        // C1 NEL survives JS trim but Foundation whitespacesAndNewlines strips it.
        expect(isDisplayableHttpHref('https://example.com/path\u0085')).toBe(false)
    })

    it('rejects empty-authority extra-slash hrefs WHATWG would recover', () => {
        expect(isDisplayableHttpHref('https:///example.com/report')).toBe(false)
        expect(isDisplayableHttpHref('http:///example.com')).toBe(false)
    })

    it('rejects multi-@ authorities that Android cannot host-parse', () => {
        expect(isDisplayableHttpHref('https://alex@example.net@example.com/report')).toBe(false)
        // Space inside authority must not truncate the multi-@ check.
        expect(isDisplayableHttpHref('https://user name@realm@example.com/report')).toBe(false)
        // Single userinfo @ remains valid.
        expect(isDisplayableHttpHref('https://user:pass@example.com/report')).toBe(true)
        // Path spaces still publish (card / export keep original bytes).
        expect(isDisplayableHttpHref('https://example.com/report Q3.pdf')).toBe(true)
    })

    it('rejects unpaired UTF-16 surrogates in hrefs', () => {
        expect(isDisplayableHttpHref('https://example.com/\uD800')).toBe(false)
    })

    it('rejects raw backslashes that diverge web vs iOS navigation', () => {
        expect(isDisplayableHttpHref('https://example.com/reports\\q3.pdf')).toBe(false)
        // Explicitly encoded backslash is intentional and must still publish.
        expect(isDisplayableHttpHref('https://example.com/reports%5Cq3.pdf')).toBe(true)
    })

    it('rejects incomplete percent-escapes that Foundation would rewrite', () => {
        expect(isDisplayableHttpHref('https://example.com/reports/100% done')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/reports/100%')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/reports/%2')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/reports/%zz')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/reports/%5Bdraft%5D.pdf')).toBe(true)
    })

    it('rejects raw query braces that Foundation would percent-encode', () => {
        expect(isDisplayableHttpHref('http://example.com/?q={summary}')).toBe(false)
        expect(isDisplayableHttpHref('http://example.com/?q=%7Bsummary%7D')).toBe(true)
        expect(isDisplayableHttpHref('https://example.com/path/{id}')).toBe(false)
        expect(isDisplayableHttpHref('https://example.com/path/%7Bid%7D')).toBe(true)
    })

    it('rejects raw query pipes and other Foundation-encoded delimiters', () => {
        expect(isDisplayableHttpHref('http://example.com/?fields=title|author')).toBe(false)
        expect(isDisplayableHttpHref('http://example.com/?fields=title%7Cauthor')).toBe(true)
        expect(isDisplayableHttpHref('http://example.com/?q=a^b')).toBe(false)
        expect(isDisplayableHttpHref('http://example.com/?q=a%5Eb')).toBe(true)
        expect(isDisplayableHttpHref('http://example.com/?q=<x>')).toBe(false)
        expect(isDisplayableHttpHref('http://example.com/?q=%3Cx%3E')).toBe(true)
    })
})

describe('parseDisplayLinksInput', () => {
    it('round-trips a concatenated landmine href as stored bytes', () => {
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        const urls = parseDisplayLinksInput([{ href, title: 'Issue 1516' }])
        expect(urls).toEqual([{ href: 'https://github.com/tiann/hapi/issues/1516', title: 'Issue 1516' }])
        expect(urls[0]?.href).toBe(href)
    })

    it('keeps unescaped spaces in stored href bytes', () => {
        const href = 'https://example.com/report Q3.pdf'
        expect(parseDisplayLinksInput([{ href, title: 'Q3' }])).toEqual([{ href, title: 'Q3' }])
    })

    it('keeps a trailing non-breaking space in stored href bytes', () => {
        const href = 'https://example.com/report\u00A0'
        expect(stripDisplayLinkHrefPadding(`  ${href}  `)).toBe(href)
        expect(isDisplayableHttpHref(href)).toBe(true)
        expect(parseDisplayLinksInput([{ href, title: 'Report' }])).toEqual([{ href, title: 'Report' }])
        expect(parseDisplayLinksInput([` ${href} `])).toEqual([{ href }])
        expect(parseDisplayLink({ href: `\t${href}\n` })).toEqual({ href })
    })

    it('accepts a bare href string in the urls array', () => {
        const href = 'https://example.com/a'
        expect(parseDisplayLinksInput([href])).toEqual([{ href }])
    })

    it('omits empty titles rather than storing blanks', () => {
        expect(parseDisplayLinksInput([{ href: 'https://example.com', title: '  ' }])).toEqual([
            { href: 'https://example.com' },
        ])
    })

    it('throws when urls is missing or empty', () => {
        expect(() => parseDisplayLinksInput(undefined)).toThrow(/urls/)
        expect(() => parseDisplayLinksInput([])).toThrow(/at least one/)
    })

    it('throws on deny-scheme hrefs instead of rewriting them', () => {
        expect(() => parseDisplayLinksInput([{ href: 'javascript:alert(1)' }])).toThrow(/rejected/)
    })
})

describe('safeParseDisplayLinksInput', () => {
    it('drops invalid entries instead of throwing (untrusted stored payloads)', () => {
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        expect(safeParseDisplayLinksInput([
            { href: 'javascript:alert(1)' },
            { href },
            { href: 'not-a-url' },
        ])).toEqual([{ href }])
    })

    it('returns [] for non-arrays', () => {
        expect(safeParseDisplayLinksInput(null)).toEqual([])
        expect(safeParseDisplayLinksInput({ href: 'https://example.com' })).toEqual([])
    })
})

describe('parseDisplayLinksToolInput', () => {
    it('accepts urls', () => {
        const href = 'https://example.com/a'
        expect(parseDisplayLinksToolInput({ urls: [{ href }] })).toEqual({
            urls: [{ href }],
        })
    })

    it('rejects texts-only input (URL cards only)', () => {
        expect(() => parseDisplayLinksToolInput({ texts: [{ value: 'x', title: 'sha' }] })).toThrow(/urls/)
    })

    it('throws when urls are missing', () => {
        expect(() => parseDisplayLinksToolInput({})).toThrow(/urls/)
    })
})

describe('buildDisplayLinksPayload', () => {
    it('stores caller href bytes on the wire payload', () => {
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        const payload = buildDisplayLinksPayload({
            urls: [{ href, title: 'display_links' }],
            id: 'link-1',
        })
        expect(payload.type).toBe('display-links')
        expect(payload.urls[0]?.href).toBe(href)
        expect(payload).not.toHaveProperty('texts')
        expect(JSON.stringify(payload)).toContain('tiann/hapi')
        expect(JSON.stringify(payload)).not.toContain('tian/hapi')
    })
})

describe('assertBoundDisplayLinksSession', () => {
    const bound = 'cc4c5807-34ce-4f2f-b8c1-b18ddc191ff0'

    it('accepts an exact match', () => {
        expect(() => assertBoundDisplayLinksSession(bound, bound)).not.toThrow()
    })

    it('rejects a missing caller id', () => {
        expect(() => assertBoundDisplayLinksSession(bound, undefined)).toThrow(/requires sessionId/)
        expect(() => assertBoundDisplayLinksSession(bound, '')).toThrow(/requires sessionId/)
    })

    it('rejects a Kinrupt id on a Sparling-bound server', () => {
        const kinrupt = '472632df-0000-0000-0000-000000000000'
        expect(() => assertBoundDisplayLinksSession(bound, kinrupt)).toThrow(/wrong-session/)
    })
})

describe('redactDisplayLinksToolInput', () => {
    it('keeps urls and drops unrelated fields', () => {
        const href = 'https://example.com/a'
        const redacted = redactDisplayLinksToolInput({
            urls: [{ href }],
            texts: [{ value: 'secret', title: 'gate' }],
            sessionId: 'sess',
            backup: 'nope',
        }) as { urls: Array<{ href: string }>; sessionId?: string; texts?: unknown; backup?: unknown }
        expect(redacted.urls).toEqual([{ href }])
        expect(redacted.sessionId).toBe('sess')
        expect(redacted).not.toHaveProperty('texts')
        expect(redacted).not.toHaveProperty('backup')
    })

    it('fail-closes for primitive and array tool inputs', () => {
        expect(redactDisplayLinksToolInput('secret')).toBe('[omitted]')
        expect(redactDisplayLinksToolInput(['secret'])).toBe('[omitted]')
    })

    it('recognizes Cursor-prefixed display_links tool names', () => {
        expect(isDisplayLinksToolName('display_links')).toBe(true)
        expect(isDisplayLinksToolName('hapi_abc_display_links')).toBe(true)
        expect(isDisplayLinksToolName('mcp__hapi__display_links')).toBe(true)
        expect(isDisplayLinksToolName('display_image')).toBe(false)
        expect(isHapiDisplayLinksToolName('hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links')).toBe(true)
        expect(isHapiDisplayLinksToolName('display_links')).toBe(false)
        expect(isHapiDisplayLinksToolName('other_server_display_links')).toBe(false)
        expect(isHapiDisplayLinksToolName('mcp__hapi__display_links')).toBe(false)
        expect(isHapiDisplayLinksToolName('hapi_docs_display_links')).toBe(false)
        expect(isHapiDisplayLinksToolName('hapi_abc_display_links')).toBe(false)
        expect(shouldRedactDisplayLinksToolInput('display_links')).toBe(false)
        expect(shouldRedactDisplayLinksToolInput('Display Links')).toBe(false)
        expect(shouldRedactDisplayLinksToolInput('hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links')).toBe(true)
        expect(shouldRedactDisplayLinksToolInput('hapi_docs_display_links')).toBe(false)
        expect(shouldRedactDisplayLinksToolInput('other_server_display_links')).toBe(false)
    })

    it('builds a per-session display_links tool name', () => {
        expect(buildDisplayLinksToolName('2acd2599-525c-4774-825f-09ce7802549d'))
            .toBe('hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links')
    })

    it('sizes the loopback body cap above a max JSON-escaped href batch', () => {
        // `\uXXXX` escape = 6 ASCII bytes per BMP code unit (Python default JSON).
        const maxEscapedHref = MAX_DISPLAY_LINKS * MAX_DISPLAY_LINK_HREF_LENGTH * 6
        expect(MAX_DISPLAY_LINKS_REQUEST_BODY_BYTES).toBeGreaterThan(maxEscapedHref)
        expect(MAX_DISPLAY_LINKS_REQUEST_BODY_BYTES).toBeGreaterThan(64 * 1024)
    })
})

describe('truncateDisplayLinkTitle', () => {
    it('does not split a trailing emoji across the UTF-16 limit', () => {
        const emoji = '😀' // two UTF-16 units
        const title = 'a'.repeat(MAX_DISPLAY_LINK_TITLE_LENGTH - 1) + emoji
        expect(title.length).toBe(MAX_DISPLAY_LINK_TITLE_LENGTH + 1)
        const truncated = truncateDisplayLinkTitle(title)
        expect(truncated.length).toBeLessThanOrEqual(MAX_DISPLAY_LINK_TITLE_LENGTH)
        expect(truncated.endsWith(emoji)).toBe(false)
        expect(truncated).toBe('a'.repeat(MAX_DISPLAY_LINK_TITLE_LENGTH - 1))
        // Published card must stay JSON-decodable (no unpaired surrogate).
        expect(() => JSON.parse(JSON.stringify({ title: truncated }))).not.toThrow()
        const parsed = parseDisplayLink({ href: 'https://example.com', title })
        expect(parsed?.title).toBe(truncated)
    })

    it('omits titles that contain unpaired UTF-16 surrogates', () => {
        const parsed = parseDisplayLink({
            href: 'https://example.com',
            title: 'ok\uD800bad',
        })
        expect(parsed).toEqual({ href: 'https://example.com' })
        expect(parsed).not.toHaveProperty('title')
    })
})
