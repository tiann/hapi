import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
    HAPI_CURSOR_ORIGIN_SESSION_ID_ENV,
    HAPI_SESSION_ID_ENV,
    resolveDisplayLinksOwningSessionId,
} from '@/agent/hapiSessionEnv'
import { configuration } from '@/configuration'
import * as tokenInit from '@/ui/tokenInit'
import {
    assertDisplayLinksPaintBase,
    assertLocalDisplayLinksTarget,
    assertNonBlankHapiApiUrlOverride,
    displayLinksAuthRequestHeaders,
    displayLinksSessionRequestHeaders,
    extractDisplayLinksPaintBase,
    handleDisplayLinksCommand,
    isDisplayLinksLoopbackRefused,
    listDisplayLinksPaintBases,
    looksLikeHref,
    MISSING_OWNING_SESSION_STAMP_ERROR,
    parseDisplayLinksArgs,
    probeDisplayLinksCredentialAccepted,
    probeDisplayLinksPaintBase,
    resolveDisplayLinksPaintBaseWithRetry,
} from './displayLinks'

describe('parseDisplayLinksArgs', () => {
    it('treats a leading http(s) href as self-target', () => {
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        expect(parseDisplayLinksArgs([href, 'Issue 1516'])).toEqual({
            help: false,
            sessionArg: null,
            href,
            title: 'Issue 1516',
        })
    })

    it('treats a quoted leading-space href as URL-first (not a session arg)', () => {
        expect(looksLikeHref('  https://example.com/report')).toBe(true)
        expect(parseDisplayLinksArgs(['  https://example.com/report', 'Report'])).toEqual({
            help: false,
            sessionArg: null,
            href: 'https://example.com/report',
            title: 'Report',
        })
    })

    it('keeps a trailing non-breaking space on a shell href', () => {
        const href = 'https://example.com/report\u00A0'
        expect(looksLikeHref(` ${href} `)).toBe(true)
        expect(parseDisplayLinksArgs([` ${href} `, 'Report'])).toEqual({
            help: false,
            sessionArg: null,
            href,
            title: 'Report',
        })
    })

    it('parses session prefix + href + title', () => {
        expect(parseDisplayLinksArgs(['abc12345', 'https://example.com', 'Example'])).toEqual({
            help: false,
            sessionArg: 'abc12345',
            href: 'https://example.com',
            title: 'Example',
        })
    })

    it('parses self token', () => {
        expect(parseDisplayLinksArgs(['self', 'https://example.com'])).toEqual({
            help: false,
            sessionArg: 'self',
            href: 'https://example.com',
            title: undefined,
        })
    })

    it('parses --help', () => {
        expect(parseDisplayLinksArgs(['--help']).help).toBe(true)
    })

    it('throws when href is missing', () => {
        expect(() => parseDisplayLinksArgs([])).toThrow(/missing href/)
        expect(() => parseDisplayLinksArgs(['self'])).toThrow(/missing href/)
    })

    it('rejects --href flag syntax; href is positional', () => {
        expect(() => parseDisplayLinksArgs(['--href', 'https://example.com'])).toThrow(/positional/)
        expect(() => parseDisplayLinksArgs(['--href=https://example.com'])).toThrow(/positional/)
    })
})

describe('assertDisplayLinksPaintBase', () => {
    it('allows literal loopback http bases', () => {
        expect(assertDisplayLinksPaintBase('http://127.0.0.1:39201').href).toBe('http://127.0.0.1:39201/')
        expect(assertDisplayLinksPaintBase('http://localhost:39201/').hostname).toBe('localhost')
        expect(assertDisplayLinksPaintBase('http://[::1]:39201/').hostname).toBe('[::1]')
    })

    it('rejects non-loopback and credentialed destinations', () => {
        expect(() => assertDisplayLinksPaintBase('https://example.com/mcp')).toThrow(/loopback/)
        expect(() => assertDisplayLinksPaintBase('http://192.168.1.10:3000')).toThrow(/loopback/)
        expect(() => assertDisplayLinksPaintBase('http://user:pass@127.0.0.1:39201')).toThrow(/embedded credentials/)
        expect(() => assertDisplayLinksPaintBase('not a url')).toThrow(/invalid/)
    })
})

describe('resolveDisplayLinksOwningSessionId', () => {
    const previousSession = process.env[HAPI_SESSION_ID_ENV]
    const previousOrigin = process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    const chatId = '2acd2599-525c-4774-825f-09ce7802549d'
    const workerId = '9b46cfe7-daf1-446a-bb24-a23208ed9e2a'

    afterEach(() => {
        if (previousSession === undefined) delete process.env[HAPI_SESSION_ID_ENV]
        else process.env[HAPI_SESSION_ID_ENV] = previousSession
        if (previousOrigin === undefined) delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        else process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = previousOrigin
    })

    it('uses Cursor origin when stamped and ignores worker-row HAPI_SESSION_ID', () => {
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = chatId
        process.env[HAPI_SESSION_ID_ENV] = workerId
        expect(resolveDisplayLinksOwningSessionId()).toBe(chatId)
    })

    it('uses HAPI_SESSION_ID only when origin is unset', () => {
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        process.env[HAPI_SESSION_ID_ENV] = chatId
        expect(resolveDisplayLinksOwningSessionId()).toBe(chatId)
    })
})

describe('assertLocalDisplayLinksTarget', () => {
    const previousSession = process.env[HAPI_SESSION_ID_ENV]
    const previousOrigin = process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    const selfId = '2acd2599-525c-4774-825f-09ce7802549d'
    const workerId = '9b46cfe7-daf1-446a-bb24-a23208ed9e2a'

    afterEach(() => {
        if (previousSession === undefined) delete process.env[HAPI_SESSION_ID_ENV]
        else process.env[HAPI_SESSION_ID_ENV] = previousSession
        if (previousOrigin === undefined) delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        else process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = previousOrigin
    })

    it('allows omitted session arg and self tokens', () => {
        process.env[HAPI_SESSION_ID_ENV] = selfId
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        expect(() => assertLocalDisplayLinksTarget(null)).not.toThrow()
        expect(() => assertLocalDisplayLinksTarget('self')).not.toThrow()
        expect(() => assertLocalDisplayLinksTarget('@me')).not.toThrow()
    })

    it('allows targeting the current session by id or prefix', () => {
        process.env[HAPI_SESSION_ID_ENV] = selfId
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        expect(() => assertLocalDisplayLinksTarget(selfId)).not.toThrow()
        expect(() => assertLocalDisplayLinksTarget(selfId.slice(0, 8))).not.toThrow()
    })

    it('accepts operator chat uuid when origin is stamped even if HAPI_SESSION_ID is a worker row', () => {
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = selfId
        process.env[HAPI_SESSION_ID_ENV] = workerId
        expect(() => assertLocalDisplayLinksTarget(selfId)).not.toThrow()
        expect(() => assertLocalDisplayLinksTarget(selfId.slice(0, 8))).not.toThrow()
        expect(() => assertLocalDisplayLinksTarget(workerId)).toThrow(/owning chat id/)
    })

    it('refuses another session id so loopback hapiMcpUrl is not opened on the caller', () => {
        process.env[HAPI_SESSION_ID_ENV] = selfId
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        expect(() => assertLocalDisplayLinksTarget('9b46cfe7-daf1-446a-bb24-a23208ed9e2a')).toThrow(
            /current local session/
        )
    })

    it('refuses an explicit prefix when owning chat id is unset', () => {
        delete process.env[HAPI_SESSION_ID_ENV]
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        expect(() => assertLocalDisplayLinksTarget('9b46cfe7')).toThrow(/current local session/)
    })
})

describe('display-links hub extra headers', () => {
    afterEach(() => {
        configuration._setExtraHeaders({})
    })

    it('includes configured extraHeaders on auth and session requests', () => {
        configuration._setExtraHeaders({ Cookie: 'CF_Authorization=from-settings' })
        expect(displayLinksAuthRequestHeaders()).toEqual({
            Cookie: 'CF_Authorization=from-settings',
            'Content-Type': 'application/json',
        })
        expect(displayLinksSessionRequestHeaders('jwt-token')).toEqual({
            Cookie: 'CF_Authorization=from-settings',
            Authorization: 'Bearer jwt-token',
        })
    })
})

describe('assertNonBlankHapiApiUrlOverride', () => {
    it('allows absent and nonempty http(s) overrides', () => {
        expect(() => assertNonBlankHapiApiUrlOverride({})).not.toThrow()
        expect(() => assertNonBlankHapiApiUrlOverride({
            HAPI_API_URL: 'http://127.0.0.1:3006',
        })).not.toThrow()
    })

    it('rejects empty, whitespace-only, and non-http(s) overrides', () => {
        expect(() => assertNonBlankHapiApiUrlOverride({ HAPI_API_URL: '' })).toThrow(/empty\/whitespace/)
        expect(() => assertNonBlankHapiApiUrlOverride({ HAPI_API_URL: '   ' })).toThrow(/empty\/whitespace/)
        expect(() => assertNonBlankHapiApiUrlOverride({ HAPI_API_URL: 'ftp://x' })).toThrow(/must be http\(s\)/)
        expect(() => assertNonBlankHapiApiUrlOverride({ HAPI_API_URL: 'not-a-url' })).toThrow(/not a valid URL/)
    })
})

describe('handleDisplayLinksCommand blank hub override', () => {
    const previousApiUrl = process.env.HAPI_API_URL

    afterEach(() => {
        vi.restoreAllMocks()
        if (previousApiUrl === undefined) delete process.env.HAPI_API_URL
        else process.env.HAPI_API_URL = previousApiUrl
    })

    it('does not initializeToken or fetch the hub when HAPI_API_URL is blank', async () => {
        process.env.HAPI_API_URL = '   '
        const initSpy = vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined as never)
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
        await expect(handleDisplayLinksCommand(['https://example.com/report'])).rejects.toThrow(/empty\/whitespace/)
        expect(initSpy).not.toHaveBeenCalled()
        expect(fetchSpy).not.toHaveBeenCalled()
    })
})

describe('handleDisplayLinksCommand resolved hub base', () => {
    const previousConfigUrl = configuration.apiUrl
    const previousToken = configuration.cliApiToken
    const previousOrigin = process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    const previousSession = process.env[HAPI_SESSION_ID_ENV]
    const owningId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

    afterEach(() => {
        vi.restoreAllMocks()
        configuration._setApiUrl(previousConfigUrl)
        configuration._setCliApiToken(previousToken)
        if (previousOrigin === undefined) delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        else process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = previousOrigin
        if (previousSession === undefined) delete process.env[HAPI_SESSION_ID_ENV]
        else process.env[HAPI_SESSION_ID_ENV] = previousSession
    })

    it('does not POST the CLI token when configuration.apiUrl is blank', async () => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined as never)
        configuration._setApiUrl('   ')
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }))
        await expect(handleDisplayLinksCommand(['https://example.com/report'])).rejects.toThrow(/empty\/whitespace/)
        expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('reuses one trimmed no-trailing-slash hub base for auth and session GET', async () => {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined as never)
        configuration._setApiUrl('  http://hub.test:3006///  ')
        configuration._setCliApiToken('cli-token')
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = owningId
        delete process.env[HAPI_SESSION_ID_ENV]

        const urls: string[] = []
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = String(input)
            urls.push(url)
            if (url === 'http://hub.test:3006/api/auth') {
                return new Response(JSON.stringify({ token: 'jwt' }), { status: 200 })
            }
            if (url === `http://hub.test:3006/api/sessions/${owningId}`) {
                return new Response(JSON.stringify({
                    session: {
                        id: owningId,
                        // Invalid paint base so we stop after hub GETs without posting a local token.
                        metadata: { hapiDisplayLinksUrl: 'https://example.com' },
                    },
                }), { status: 200 })
            }
            return new Response('{}', { status: 500 })
        })

        // Non-loopback paint URL fails the health probe → bounded session refresh.
        // Hub base must stay the single trimmed form across auth + every retry GET.
        await expect(handleDisplayLinksCommand(['https://example.com/report'])).rejects.toThrow(
            /unreachable|loopback|session mismatch/,
        )
        expect(urls[0]).toBe('http://hub.test:3006/api/auth')
        expect(urls.slice(1).length).toBeGreaterThanOrEqual(1)
        expect(urls.slice(1).every((u) => u === `http://hub.test:3006/api/sessions/${owningId}`)).toBe(true)
        expect(new Set(urls).size).toBe(2)
    })
})

describe('resolveDisplayLinksPaintBaseWithRetry', () => {
    it('returns immediately when metadata already has a paint URL', async () => {
        const fetchDetail = vi.fn()
        const result = await resolveDisplayLinksPaintBaseWithRetry({
            session: {
                id: 's1',
                metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:9/' },
            },
            hubBase: 'http://hub.test',
            headers: {},
            fetchDetail,
            sleep: async () => {},
        })
        expect(result.paintBase).toBe('http://127.0.0.1:9/')
        expect(fetchDetail).not.toHaveBeenCalled()
    })

    it('retries session GET when the first metadata lacks a paint URL', async () => {
        const fetchDetail = vi.fn()
            .mockResolvedValueOnce({
                id: 's1',
                metadata: {},
            })
            .mockResolvedValueOnce({
                id: 's1',
                metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:4242/' },
            })
        const sleeps: number[] = []
        const result = await resolveDisplayLinksPaintBaseWithRetry({
            session: { id: 's1', metadata: {} },
            hubBase: 'http://hub.test',
            headers: { Authorization: 'Bearer x' },
            fetchDetail,
            sleep: async (ms) => { sleeps.push(ms) },
            attempts: 5,
            delayMs: 10,
        })
        expect(result.paintBase).toBe('http://127.0.0.1:4242/')
        expect(fetchDetail).toHaveBeenCalledTimes(2)
        expect(fetchDetail).toHaveBeenCalledWith('http://hub.test', 's1', { Authorization: 'Bearer x' })
        expect(sleeps.length).toBeGreaterThanOrEqual(1)
    })

    it('refreshes when the first paint URL is a closed loopback (old then replacement)', async () => {
        const refused = Object.assign(new TypeError('fetch failed'), {
            cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }),
        })
        expect(isDisplayLinksLoopbackRefused(refused)).toBe(true)
        expect(isDisplayLinksLoopbackRefused(
            Object.assign(new Error('Unable to connect'), { code: 'ConnectionRefused' }),
        )).toBe(true)

        const fetchDetail = vi.fn().mockResolvedValue({
            id: 's1',
            metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:4242/' },
        })
        const probe = vi.fn()
            .mockRejectedValueOnce(refused)
            .mockResolvedValueOnce(undefined)

        const result = await resolveDisplayLinksPaintBaseWithRetry({
            session: {
                id: 's1',
                metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:9/' },
            },
            hubBase: 'http://hub.test',
            headers: {},
            fetchDetail,
            probe,
            sleep: async () => {},
            attempts: 4,
            delayMs: 1,
        })
        expect(result.paintBase).toBe('http://127.0.0.1:4242/')
        expect(probe).toHaveBeenCalledTimes(2)
        expect(probe).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:9/')
        expect(probe).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:4242/')
        expect(fetchDetail).toHaveBeenCalledTimes(1)
    })

    it('refreshes when an unrelated HTTP service answers on the old port', async () => {
        const fetchDetail = vi.fn().mockResolvedValue({
            id: 's1',
            metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:4242/' },
        })
        const probe = vi.fn(async (base: string) => {
            if (base.includes(':9')) {
                throw new Error('display-links health session mismatch (stale or unrelated listener)')
            }
        })
        const result = await resolveDisplayLinksPaintBaseWithRetry({
            session: {
                id: 's1',
                metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:9/' },
            },
            hubBase: 'http://hub.test',
            headers: {},
            fetchDetail,
            probe,
            sleep: async () => {},
            attempts: 4,
            delayMs: 1,
        })
        expect(result.paintBase).toBe('http://127.0.0.1:4242/')
        expect(probe).toHaveBeenCalledTimes(2)
    })

    it('uses healthy hapiMcpUrl when dedicated hapiDisplayLinksUrl fails health', async () => {
        expect(listDisplayLinksPaintBases({
            hapiDisplayLinksUrl: 'http://127.0.0.1:9/',
            hapiMcpUrl: 'http://127.0.0.1:4242/',
        })).toEqual(['http://127.0.0.1:9/', 'http://127.0.0.1:4242/'])
        expect(listDisplayLinksPaintBases({
            hapiDisplayLinksUrl: 'http://127.0.0.1:4242/',
            hapiMcpUrl: 'http://127.0.0.1:4242/',
        })).toEqual(['http://127.0.0.1:4242/'])

        const fetchDetail = vi.fn()
        const probe = vi.fn(async (base: string) => {
            if (base.includes(':9')) {
                throw new Error('display-links health session mismatch (stale or unrelated listener)')
            }
        })
        const result = await resolveDisplayLinksPaintBaseWithRetry({
            session: {
                id: 's1',
                metadata: {
                    hapiDisplayLinksUrl: 'http://127.0.0.1:9/',
                    hapiMcpUrl: 'http://127.0.0.1:4242/',
                },
            },
            hubBase: 'http://hub.test',
            headers: {},
            fetchDetail,
            probe,
            sleep: async () => {},
            attempts: 4,
            delayMs: 1,
        })
        expect(result.paintBase).toBe('http://127.0.0.1:4242/')
        expect(probe).toHaveBeenNthCalledWith(1, 'http://127.0.0.1:9/')
        expect(probe).toHaveBeenNthCalledWith(2, 'http://127.0.0.1:4242/')
        expect(probe).toHaveBeenCalledTimes(2)
        expect(fetchDetail).not.toHaveBeenCalled()
    })

    it('throws the restart-session error after exhausted retries', async () => {
        const fetchDetail = vi.fn().mockResolvedValue({ id: 's1', metadata: {} })
        await expect(resolveDisplayLinksPaintBaseWithRetry({
            session: { id: 's1', metadata: {} },
            hubBase: 'http://hub.test',
            headers: {},
            fetchDetail,
            sleep: async () => {},
            attempts: 3,
            delayMs: 1,
        })).rejects.toThrow(/hapiDisplayLinksUrl\/hapiMcpUrl/)
        expect(fetchDetail).toHaveBeenCalledTimes(2)
        expect(extractDisplayLinksPaintBase({})).toBeNull()
    })
})

describe('probeDisplayLinksPaintBase', () => {
    it('requires health JSON identifying the expected session', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(new Response(
            JSON.stringify({ ok: true, sessionId: 's1' }),
            { status: 200 },
        ))
        await probeDisplayLinksPaintBase('http://127.0.0.1:4242/', 's1', fetchImpl as unknown as typeof fetch)
        expect(fetchImpl).toHaveBeenCalledWith(
            'http://127.0.0.1:4242/display-links',
            expect.objectContaining({ method: 'GET' }),
        )
    })

    it('rejects unrelated HTTP (ok without matching sessionId)', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(new Response(
            JSON.stringify({ ok: true }),
            { status: 200 },
        ))
        await expect(
            probeDisplayLinksPaintBase('http://127.0.0.1:9/', 's1', fetchImpl as unknown as typeof fetch),
        ).rejects.toThrow(/session mismatch/)
    })

    it('rejects probe timeouts instead of treating them as success', async () => {
        const timeout = Object.assign(new Error('The operation was aborted due to timeout'), {
            name: 'TimeoutError',
        })
        const fetchImpl = vi.fn().mockRejectedValue(timeout)
        await expect(
            probeDisplayLinksPaintBase('http://127.0.0.1:9/', 's1', fetchImpl as unknown as typeof fetch),
        ).rejects.toBe(timeout)
    })
})

describe('probeDisplayLinksCredentialAccepted', () => {
    it('accepts a listener response that validates the terminal credential', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(new Response(
            JSON.stringify({ ok: true, sessionId: 's1', credential: 'accepted' }),
            { status: 200 },
        ))
        await probeDisplayLinksCredentialAccepted(
            'http://127.0.0.1:4242/',
            's1',
            'terminal-token',
            fetchImpl as unknown as typeof fetch,
        )
        expect(fetchImpl).toHaveBeenCalledWith(
            'http://127.0.0.1:4242/display-links',
            expect.objectContaining({
                method: 'GET',
                headers: { 'x-hapi-display-links-token': 'terminal-token' },
            }),
        )
    })

    it('rejects a listener that refuses the terminal credential', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(new Response(
            JSON.stringify({ ok: false, error: 'unauthorized' }),
            { status: 401 },
        ))
        await expect(probeDisplayLinksCredentialAccepted(
            'http://127.0.0.1:4242/',
            's1',
            'other-home-token',
            fetchImpl as unknown as typeof fetch,
        )).rejects.toThrow(/rejected this terminal credential/)
    })

    it('rejects unauthenticated health JSON as credential acceptance', async () => {
        const fetchImpl = vi.fn().mockResolvedValue(new Response(
            JSON.stringify({ ok: true, sessionId: 's1' }),
            { status: 200 },
        ))
        await expect(probeDisplayLinksCredentialAccepted(
            'http://127.0.0.1:4242/',
            's1',
            'terminal-token',
            fetchImpl as unknown as typeof fetch,
        )).rejects.toThrow(/did not accept this terminal credential/)
    })
})

describe('handleDisplayLinksCommand credential replacement', () => {
    const previousConfigUrl = configuration.apiUrl
    const previousToken = configuration.cliApiToken
    const previousOrigin = process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
    const previousSession = process.env[HAPI_SESSION_ID_ENV]
    const previousHome = process.env.HAPI_HOME
    const owningId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const firstToken = 'aa'.repeat(32)
    const replacementToken = 'bb'.repeat(32)
    let home: string | undefined

    afterEach(() => {
        vi.restoreAllMocks()
        configuration._setApiUrl(previousConfigUrl)
        configuration._setCliApiToken(previousToken)
        if (previousOrigin === undefined) delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
        else process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = previousOrigin
        if (previousSession === undefined) delete process.env[HAPI_SESSION_ID_ENV]
        else process.env[HAPI_SESSION_ID_ENV] = previousSession
        if (previousHome === undefined) delete process.env.HAPI_HOME
        else process.env.HAPI_HOME = previousHome
        if (home) {
            rmSync(home, { recursive: true, force: true })
            home = undefined
        }
    })

    function seedCredential(token: string): string {
        home = mkdtempSync(join(tmpdir(), 'hapi-display-links-cred-'))
        process.env.HAPI_HOME = home
        const dir = join(home, 'sessions', owningId)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const path = join(dir, 'display-links.token')
        writeFileSync(path, `${token}\n`, { encoding: 'utf8', mode: 0o600 })
        return path
    }

    function stubPublishFetch(options: {
        onFirstPost: () => void
        acceptToken: string
        posts: string[]
    }): void {
        vi.spyOn(tokenInit, 'initializeToken').mockResolvedValue(undefined as never)
        configuration._setApiUrl('http://hub.test:3006')
        configuration._setCliApiToken('cli-token')
        process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV] = owningId
        delete process.env[HAPI_SESSION_ID_ENV]
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (url === 'http://hub.test:3006/api/auth') {
                return new Response(JSON.stringify({ token: 'jwt' }), { status: 200 })
            }
            if (url === `http://hub.test:3006/api/sessions/${owningId}`) {
                return new Response(JSON.stringify({
                    session: {
                        id: owningId,
                        metadata: { hapiDisplayLinksUrl: 'http://127.0.0.1:4242/' },
                    },
                }), { status: 200 })
            }
            if (url === 'http://127.0.0.1:4242/display-links' && method === 'GET') {
                return new Response(JSON.stringify({ ok: true, sessionId: owningId }), { status: 200 })
            }
            if (url === 'http://127.0.0.1:4242/display-links' && method === 'POST') {
                const headers = new Headers(init?.headers)
                const presented = headers.get('x-hapi-display-links-token') ?? ''
                options.posts.push(presented)
                if (options.posts.length === 1) options.onFirstPost()
                if (presented === options.acceptToken) {
                    return new Response(JSON.stringify({ ok: true, urlCount: 1 }), { status: 200 })
                }
                return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 })
            }
            return new Response(`unexpected ${method} ${url}`, { status: 500 })
        })
    }

    it('retries once when a 401 follows a replaced session credential', async () => {
        const path = seedCredential(firstToken)
        const posts: string[] = []
        stubPublishFetch({
            posts,
            acceptToken: replacementToken,
            onFirstPost: () => {
                writeFileSync(path, `${replacementToken}\n`, { encoding: 'utf8', mode: 0o600 })
            },
        })

        await handleDisplayLinksCommand(['https://example.com/report', 'Report'])
        expect(posts).toEqual([firstToken, replacementToken])
    })

    it('does not retry a 401 when the published credential is unchanged', async () => {
        seedCredential(firstToken)
        const posts: string[] = []
        stubPublishFetch({
            posts,
            acceptToken: replacementToken,
            onFirstPost: () => {},
        })

        await expect(handleDisplayLinksCommand(['https://example.com/report'])).rejects.toThrow(/unauthorized/)
        expect(posts).toEqual([firstToken])
    })
})

describe('hapi-display-links helper credential replacement', () => {
    const owningId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const firstToken = 'aa'.repeat(32)
    const replacementToken = 'bb'.repeat(32)

    async function listen(server: ReturnType<typeof createServer>): Promise<number> {
        await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('missing listen port')
        return address.port
    }

    async function readBody(req: IncomingMessage): Promise<string> {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        return Buffer.concat(chunks).toString('utf8')
    }

    it('retries once when a 401 follows a replaced session credential', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-display-links-helper-'))
        const tokenPath = join(home, 'sessions', owningId, 'display-links.token')
        mkdirSync(join(home, 'sessions', owningId), { recursive: true, mode: 0o700 })
        writeFileSync(tokenPath, `${firstToken}\n`, { encoding: 'utf8', mode: 0o600 })
        const posts: string[] = []

        const paint = createServer((req: IncomingMessage, res: ServerResponse) => {
            if (req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ ok: true, sessionId: owningId }))
                return
            }
            const presented = String(req.headers['x-hapi-display-links-token'] ?? '')
            posts.push(presented)
            if (posts.length === 1) {
                writeFileSync(tokenPath, `${replacementToken}\n`, { encoding: 'utf8', mode: 0o600 })
            }
            if (presented === replacementToken) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ ok: true, urlCount: 1 }))
                return
            }
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }))
        })
        const paintPort = await listen(paint)

        const hub = createServer(async (req: IncomingMessage, res: ServerResponse) => {
            await readBody(req)
            if (req.method === 'POST' && req.url === '/api/auth') {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ token: 'jwt' }))
                return
            }
            if (req.method === 'GET' && req.url === `/api/sessions/${owningId}`) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({
                    session: {
                        id: owningId,
                        metadata: { hapiDisplayLinksUrl: `http://127.0.0.1:${paintPort}/` },
                    },
                }))
                return
            }
            res.writeHead(404)
            res.end('missing')
        })
        const hubPort = await listen(hub)

        try {
            const script = resolve(__dirname, '../../../scripts/tooling/hapi-display-links.mjs')
            const result = await new Promise<{ status: number | null, stdout: string, stderr: string }>((resolvePromise) => {
                const child = spawn('bun', [script, 'https://example.com/report', 'Report'], {
                    env: {
                        ...process.env,
                        HAPI_HOME: home,
                        HAPI_API_URL: `http://127.0.0.1:${hubPort}`,
                        CLI_API_TOKEN: 'cli-token',
                        HAPI_SESSION_ID: owningId,
                        HAPI_CURSOR_ORIGIN_SESSION_ID: '',
                    },
                })
                let stdout = ''
                let stderr = ''
                child.stdout.on('data', (chunk) => { stdout += String(chunk) })
                child.stderr.on('data', (chunk) => { stderr += String(chunk) })
                child.on('close', (status) => resolvePromise({ status, stdout, stderr }))
            })
            expect(result.status, result.stderr).toBe(0)
            expect(posts).toEqual([firstToken, replacementToken])
        } finally {
            await new Promise<void>((resolveClose) => paint.close(() => resolveClose()))
            await new Promise<void>((resolveClose) => hub.close(() => resolveClose()))
            rmSync(home, { recursive: true, force: true })
        }
    })
})

describe('MISSING_OWNING_SESSION_STAMP_ERROR', () => {
    it('does not advise a bare UUID without the owning stamp', () => {
        expect(MISSING_OWNING_SESSION_STAMP_ERROR).toMatch(/Rerun inside the target HAPI-wrapped session/)
        expect(MISSING_OWNING_SESSION_STAMP_ERROR).toMatch(/export the owning session/)
        expect(MISSING_OWNING_SESSION_STAMP_ERROR).not.toMatch(/pass the chat URL uuid explicitly/)
        expect(MISSING_OWNING_SESSION_STAMP_ERROR).toMatch(/bare UUID argument still needs the stamp/)
    })
})
