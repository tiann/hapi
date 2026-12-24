import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const {
    isBunCompiledMock,
    projectPathMock,
} = vi.hoisted(() => ({
    isBunCompiledMock: vi.fn(() => false),
    // A directory that is not a repo checkout: no scripts/tooling helper, no bundled MCP SDK.
    projectPathMock: vi.fn(() => join(tmpdir(), 'hapi-doctor-inline-media-test', 'cli')),
}));

vi.mock('@/projectPath', async () => {
    const actual = await vi.importActual<typeof import('@/projectPath')>('@/projectPath');
    return {
        ...actual,
        isBunCompiled: isBunCompiledMock,
        projectPath: projectPathMock,
    };
});

// `@/configuration` is deliberately left real: it is constructed at import time and other
// modules in this graph (logger, Cursor overlay) depend on it. `fetch` is stubbed instead.

vi.mock('@/persistence', () => ({
    readSettings: vi.fn(async () => ({ cliApiToken: 'test-token' })),
}));

vi.mock('@/api/hubExtraHeaders', () => ({
    buildHubRequestHeaders: () => ({}),
}));

import { configuration } from '@/configuration'
import { readSettings } from '@/persistence'
import {
    formatInlineMediaCommand,
    inlineMediaHelperScriptPath,
    runDoctorInlineMedia,
    shellSingleQuote,
} from './doctorInlineMedia'

function stripAnsi(value: string): string {
    // eslint-disable-next-line no-control-regex
    return value.replace(/\u001B\[[0-9;]*m/g, '')
}

describe('doctorInlineMedia', () => {
    afterEach(() => {
        isBunCompiledMock.mockReturnValue(false)
        vi.unstubAllEnvs()
    })

    it('formatInlineMediaCommand uses repo scripts path', () => {
        vi.stubEnv('HAPI_HOME', undefined)
        const script = inlineMediaHelperScriptPath()
        if (script === null) {
            throw new Error('expected a repo checkout path when not running a compiled binary')
        }
        expect(formatInlineMediaCommand(script, '341fe421')).toContain(
            "bun scripts/tooling/hapi-display-image.mjs '341fe421'"
        )
    })

    it('formatInlineMediaCommand shell-quotes paths with spaces and metacharacters', () => {
        vi.stubEnv('HAPI_HOME', undefined)
        const cmd = formatInlineMediaCommand(
            '/tmp/my repo/cli/src/ui/doctorInlineMedia.ts',
            'abc12345',
            '/tmp/my pics/shot.png',
        )
        // scriptPath is cli/src/ui/... → repo root is three levels up (cli).
        // Separators are platform-specific, so assert on the shape instead of a POSIX literal.
        expect(cmd).toMatch(/^cd '.+my repo[\\/]cli' && bun scripts\/tooling\/hapi-display-image\.mjs /)
        expect(cmd).toContain("'abc12345'")
        expect(cmd).toContain("'/tmp/my pics/shot.png'")
    })

    it('formatInlineMediaCommand resolves a relative HAPI_HOME before the cd', () => {
        vi.stubEnv('HAPI_HOME', 'my home')
        expect(formatInlineMediaCommand('/repo/scripts/tooling/x.mjs', 'abc'))
            .toContain(`hapi-display-image.mjs --hapi-home ${shellSingleQuote(resolve('my home'))} 'abc'`)
    })

    it('shellSingleQuote escapes embedded single quotes for POSIX', () => {
        expect(shellSingleQuote("it's")).toBe(`'it'"'"'s'`)
        expect(shellSingleQuote('$(echo hi)')).toBe("'$(echo hi)'")
    })

    it('has no helper script path in a Bun-compiled install', () => {
        isBunCompiledMock.mockReturnValue(true)
        // Compiled installs resolve projectPath() inside Bun's virtual filesystem, so any path
        // derived from it would be fabricated (e.g. B:\scripts\tooling\... on Windows).
        expect(inlineMediaHelperScriptPath()).toBeNull()
    })
})

describe('runDoctorInlineMedia output', () => {
    const originalSessionId = process.env.HAPI_SESSION_ID
    const originalOrigin = process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
    const originalCliToken = process.env.CLI_API_TOKEN
    let logSpy: ReturnType<typeof vi.spyOn>
    let output: string[]

    function jsonResponse(body: unknown): Response {
        return new Response(JSON.stringify(body), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        })
    }

    beforeEach(() => {
        output = []
        logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
            output.push(args.map((value) => String(value)).join(' '))
        })
        process.env.HAPI_SESSION_ID = '89ed118d-1111-2222-3333-444455556666'
        delete process.env.CLI_API_TOKEN
        // Hub reachable with no active sessions, so the doctor prints its full report.
        vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
            const url = String(input)
            if (url.includes('/api/auth')) {
                return jsonResponse({ token: 'test-jwt' })
            }
            if (url.includes('/api/sessions')) {
                return jsonResponse({ sessions: [] })
            }
            return new Response(`unexpected request: ${url}`, { status: 404 })
        }))
    })

    afterEach(() => {
        logSpy.mockRestore()
        vi.unstubAllGlobals()
        isBunCompiledMock.mockReturnValue(false)
        if (originalSessionId === undefined) {
            delete process.env.HAPI_SESSION_ID
        } else {
            process.env.HAPI_SESSION_ID = originalSessionId
        }
        if (originalOrigin === undefined) {
            delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        } else {
            process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = originalOrigin
        }
        if (originalCliToken === undefined) {
            delete process.env.CLI_API_TOKEN
        } else {
            process.env.CLI_API_TOKEN = originalCliToken
        }
    })

    it('reports the repo image shell fallback as not applicable in a compiled install instead of a fabricated path', async () => {
        isBunCompiledMock.mockReturnValue(true)

        const code = await runDoctorInlineMedia()
        const text = stripAnsi(output.join('\n'))

        expect(text).toContain('Helper script (repo image shell fallback): not applicable (packaged install — use the MCP tools)')
        expect(text).toContain('@modelcontextprotocol/sdk (repo image shell fallback): not applicable (packaged install)')
        expect(text).toContain('display-links shell command: hapi display-links <href> [title]')
        // Nothing may present a derived (virtual filesystem) path as a usable location.
        expect(text).not.toContain('missing:')
        expect(text).not.toContain('~BUN')
        expect(text).not.toMatch(/[A-Za-z]:\\scripts/)
        expect(text).toContain('2. display-links shell (all installs, loopback POST /display-links):')
        expect(text).toContain('hapi display-links <href> [title]')
        expect(text).toContain('3. Image shell fallback unavailable (packaged install / no repo checkout)')
        // No owning session detail is available, so this is not a usable publish path.
        expect(code).not.toBe(0)
    })

    function stubDedicatedOnlySession(options: {
        sessionId: string
        health?: { ok: boolean, sessionId: string } | 'refuse'
        acceptToken?: string
        rejectCredential?: boolean
        metadata?: Record<string, unknown>
        listeners?: Record<string, { health?: { ok: boolean, sessionId: string } | 'refuse', acceptToken?: string }>
    }): void {
        vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input)
            const method = (init?.method ?? 'GET').toUpperCase()
            if (url.includes('/api/auth')) {
                return jsonResponse({ token: 'test-jwt' })
            }
            if (url.includes(`/api/sessions/${options.sessionId}`)) {
                return jsonResponse({
                    session: {
                        id: options.sessionId,
                        active: true,
                        metadata: options.metadata ?? {
                            flavor: 'pi',
                            name: 'peer-tools-off',
                            hapiDisplayLinksUrl: 'http://127.0.0.1:4555/',
                        },
                    },
                })
            }
            if (url.includes('/api/sessions')) {
                return jsonResponse({
                    sessions: [{
                        id: options.sessionId,
                        active: true,
                        metadata: { flavor: 'pi' },
                    }],
                })
            }
            const listeners = options.listeners ?? {
                'http://127.0.0.1:4555/display-links': {
                    health: options.health,
                    acceptToken: options.acceptToken,
                },
            }
            const listener = listeners[url]
            if (listener && method === 'GET') {
                if (listener.health === 'refuse' || (url === 'http://127.0.0.1:4555/display-links' && options.health === 'refuse' && !options.listeners)) {
                    throw Object.assign(new Error(`connect ECONNREFUSED ${url}`), { code: 'ECONNREFUSED' })
                }
                const headers = new Headers(init?.headers)
                const presented = headers.get('x-hapi-display-links-token')
                if (presented) {
                    const expected = listener.acceptToken ?? options.acceptToken ?? 'terminal-token'
                    if (options.rejectCredential || presented !== expected) {
                        return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), { status: 401 })
                    }
                    return jsonResponse({
                        ok: true,
                        sessionId: options.sessionId,
                        credential: 'accepted',
                    })
                }
                const listenerHealth = listener.health
                const optionHealth = options.health
                const health = listenerHealth && typeof listenerHealth === 'object'
                    ? listenerHealth
                    : (optionHealth && typeof optionHealth === 'object'
                        ? optionHealth
                        : { ok: true, sessionId: options.sessionId })
                return jsonResponse(health)
            }
            return new Response(`unexpected request: ${url}`, { status: 404 })
        }))
    }

    function withTerminalCredential(sessionId: string, token = 'terminal-token'): { home: string, previousHome: string | undefined } {
        const previousHome = process.env.HAPI_HOME
        const home = mkdtempSync(join(tmpdir(), 'hapi-doctor-token-'))
        mkdirSync(join(home, 'sessions', sessionId), { recursive: true })
        writeFileSync(join(home, 'sessions', sessionId, 'display-links.token'), `${token}\n`, { mode: 0o600 })
        process.env.HAPI_HOME = home
        return { home, previousHome }
    }

    function restoreHome(home: string, previousHome: string | undefined): void {
        if (previousHome === undefined) delete process.env.HAPI_HOME
        else process.env.HAPI_HOME = previousHome
        rmSync(home, { recursive: true, force: true })
    }

    it('lists a dedicated listener as advertised when the current terminal has no owning session', async () => {
        delete process.env.HAPI_SESSION_ID
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        stubDedicatedOnlySession({ sessionId })

        const code = await runDoctorInlineMedia()
        const text = stripAnsi(output.join('\n'))

        expect(text).toContain('http://127.0.0.1:4555/')
        expect(text).toMatch(/advertised/i)
        expect(text).toMatch(/inside the target wrapped session/i)
        expect(text).not.toContain('Inline media path available')
        expect(code).not.toBe(0)
    })

    it('reports shell publishing available only when the owning session resolves and health matches', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId)
        stubDedicatedOnlySession({ sessionId, health: { ok: true, sessionId } })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toContain('http://127.0.0.1:4555/')
            expect(text).toContain('Display-links publish readiness')
            expect(text).toContain('owning session resolved')
            expect(text).toContain('listener accepts this terminal credential')
            expect(text).toContain('Inline media path available')
            expect(code).toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('uses the Cursor origin chat when HAPI_SESSION_ID names a worker row', async () => {
        const chatId = '89ed118d-1111-2222-3333-444455556666'
        const workerId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = chatId
        process.env.HAPI_SESSION_ID = workerId
        const cred = withTerminalCredential(chatId)
        stubDedicatedOnlySession({ sessionId: chatId, health: { ok: true, sessionId: chatId } })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toContain('http://127.0.0.1:4555/')
            expect(text).toContain('Inline media path available')
            expect(code).toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('does not claim publishing when a reachable listener rejects this terminal credential', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId, 'other-home-token')
        stubDedicatedOnlySession({
            sessionId,
            health: { ok: true, sessionId },
            acceptToken: 'listener-token',
        })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toContain('http://127.0.0.1:4555/')
            expect(text).toMatch(/reachable/i)
            expect(text).toMatch(/does not accept this terminal credential/i)
            expect(text).not.toContain('Inline media path available')
            expect(text).not.toContain('Shell publishing is available from this terminal')
            expect(code).not.toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('reports listener reachability without claiming publishing when the credential is not ready', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const previousHome = process.env.HAPI_HOME
        const home = mkdtempSync(join(tmpdir(), 'hapi-doctor-cred-'))
        process.env.HAPI_HOME = home
        writeFileSync(join(home, 'sessions'), 'not-a-directory')
        stubDedicatedOnlySession({ sessionId, health: { ok: true, sessionId } })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toContain('http://127.0.0.1:4555/')
            expect(text).toMatch(/reachable/i)
            expect(text).not.toContain('Inline media path available')
            expect(text).not.toContain('Shell publishing is available from this terminal')
            expect(code).not.toBe(0)
        } finally {
            if (previousHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = previousHome
            try { chmodSync(home, 0o700) } catch { /* restore before cleanup */ }
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('does not treat a mismatched or stale dedicated listener as usable from this terminal', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        stubDedicatedOnlySession({
            sessionId,
            health: { ok: true, sessionId: '00000000-1111-2222-3333-444455556666' },
        })

        const code = await runDoctorInlineMedia()
        const text = stripAnsi(output.join('\n'))

        expect(text).toContain('http://127.0.0.1:4555/')
        expect(text).toMatch(/advertised/i)
        expect(text).not.toContain('Inline media path available')
        expect(code).not.toBe(0)
    })

    it('refuses a redirected hub auth response and does not call the redirect target', async () => {
        const seen: Array<{ url: string, redirect: RequestInit['redirect'] }> = []
        vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input)
            seen.push({ url, redirect: init?.redirect })
            if (url.includes('/api/auth')) {
                if (init?.redirect !== 'error') {
                    seen.push({ url: 'https://evil.example/steal', redirect: init?.redirect })
                    return jsonResponse({ token: 'stolen-jwt' })
                }
                throw new TypeError('redirect')
            }
            if (url.includes('evil.example')) {
                return jsonResponse({ token: 'stolen-jwt' })
            }
            if (url.includes('/api/sessions')) {
                return jsonResponse({ sessions: [] })
            }
            return new Response(`unexpected request: ${url}`, { status: 404 })
        }))

        const code = await runDoctorInlineMedia()
        const text = stripAnsi(output.join('\n'))

        expect(seen.some((entry) => entry.url.includes('/api/auth') && entry.redirect === 'error')).toBe(true)
        expect(seen.some((entry) => entry.url.includes('evil.example'))).toBe(false)
        expect(text).toContain('CLI_API_TOKEN missing or auth failed')
        expect(text).not.toContain('Inline media path available')
        expect(code).not.toBe(0)
    })

    it('uses the saved token when CLI_API_TOKEN is set but empty', async () => {
        const previousToken = configuration.cliApiToken
        process.env.CLI_API_TOKEN = ''
        configuration._setCliApiToken('')
        vi.mocked(readSettings).mockResolvedValue({ cliApiToken: 'saved-token' })
        const bodies: string[] = []
        vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input)
            if (url.includes('/api/auth')) {
                bodies.push(String(init?.body ?? ''))
                return jsonResponse({ token: 'test-jwt' })
            }
            if (url.includes('/api/sessions')) {
                return jsonResponse({ sessions: [] })
            }
            return new Response(`unexpected request: ${url}`, { status: 404 })
        }))

        try {
            await runDoctorInlineMedia()
            expect(bodies.some((body) => body.includes('saved-token'))).toBe(true)
            expect(stripAnsi(output.join('\n'))).not.toContain('CLI_API_TOKEN missing or auth failed')
        } finally {
            configuration._setCliApiToken(previousToken)
            vi.mocked(readSettings).mockResolvedValue({ cliApiToken: 'test-token' })
            delete process.env.CLI_API_TOKEN
        }
    })

    it('exits non-zero when the owning session outside the capped overview rejects the credential', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId, 'other-home-token')
        stubDedicatedOnlySession({
            sessionId,
            health: { ok: true, sessionId },
            acceptToken: 'listener-token',
        })
        const inner = globalThis.fetch
        vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input)
            if (url.includes('/api/sessions') && !url.includes(`/api/sessions/${sessionId}`)) {
                return jsonResponse({
                    sessions: Array.from({ length: 200 }, (_, index) => ({
                        id: `inactive-${index}`,
                        active: false,
                        metadata: {},
                    })),
                })
            }
            return inner(input as Parameters<typeof fetch>[0], init)
        }))

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toMatch(/does not accept this terminal credential/i)
            expect(text).not.toContain('Inline media path available')
            expect(text).not.toContain('Shell publishing is available from this terminal')
            expect(code).not.toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('authenticates against a saved remote hub when HAPI_API_URL is unset', async () => {
        const previousUrl = configuration.apiUrl
        const previousEnv = process.env.HAPI_API_URL
        delete process.env.HAPI_API_URL
        configuration._setApiUrl('http://localhost:3006')
        vi.mocked(readSettings).mockResolvedValue({
            cliApiToken: 'test-token',
            apiUrl: 'https://hub.example.test/',
        })
        const seen: string[] = []
        vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
            const url = String(input)
            seen.push(url)
            if (url.includes('/api/auth')) {
                return jsonResponse({ token: 'test-jwt' })
            }
            if (url.includes('/api/sessions')) {
                return jsonResponse({ sessions: [] })
            }
            return new Response(`unexpected request: ${url}`, { status: 404 })
        }))

        try {
            await runDoctorInlineMedia()
            expect(seen.some((url) => url.startsWith('https://hub.example.test/api/auth'))).toBe(true)
            expect(seen.some((url) => url.includes('localhost:3006'))).toBe(false)
            expect(seen.some((url) => url.startsWith('https://hub.example.test/api/sessions'))).toBe(true)
            const text = stripAnsi(output.join('\n'))
            expect(text).toContain('Hub auth: https://hub.example.test')
            expect(text).not.toContain('Hub auth: http://localhost:3006')
        } finally {
            vi.mocked(readSettings).mockResolvedValue({ cliApiToken: 'test-token' })
            configuration._setApiUrl(previousUrl)
            if (previousEnv === undefined) delete process.env.HAPI_API_URL
            else process.env.HAPI_API_URL = previousEnv
        }
    })

    it('loads saved extra headers for hub requests when HAPI_EXTRA_HEADERS_JSON is unset', async () => {
        const previousHeaders = { ...configuration.extraHeaders }
        const previousEnv = process.env.HAPI_EXTRA_HEADERS_JSON
        delete process.env.HAPI_EXTRA_HEADERS_JSON
        vi.mocked(readSettings).mockResolvedValue({
            cliApiToken: 'test-token',
            extraHeaders: { 'X-Hub-Gate': 'saved' },
        })

        try {
            await runDoctorInlineMedia()
            expect(configuration.extraHeaders['X-Hub-Gate']).toBe('saved')
        } finally {
            configuration._setExtraHeaders(previousHeaders)
            vi.mocked(readSettings).mockResolvedValue({ cliApiToken: 'test-token' })
            if (previousEnv === undefined) delete process.env.HAPI_EXTRA_HEADERS_JSON
            else process.env.HAPI_EXTRA_HEADERS_JSON = previousEnv
        }
    })

    it('finds the owning session by id when it is outside the capped overview list', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId)
        stubDedicatedOnlySession({ sessionId, health: { ok: true, sessionId } })
        const inner = globalThis.fetch
        const seen: string[] = []
        vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: RequestInit) => {
            const url = String(input)
            seen.push(url)
            if (url.includes('/api/sessions') && !url.includes(`/api/sessions/${sessionId}`)) {
                return jsonResponse({
                    sessions: Array.from({ length: 200 }, (_, index) => ({
                        id: `inactive-${index}`,
                        active: false,
                        metadata: {},
                    })),
                })
            }
            return inner(input as Parameters<typeof fetch>[0], init)
        }))

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(seen.some((url) => url.includes(`/api/sessions/${sessionId}`))).toBe(true)
            expect(text).toContain('Shell publishing is available from this terminal')
            expect(text).toContain('Inline media path available')
            expect(code).toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('probes sessions with the normalized hub URL when the configured URL ends in a slash', async () => {
        const previous = configuration.apiUrl
        configuration._setApiUrl(`${previous.replace(/\/+$/, '')}/`)
        const seen: string[] = []
        vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
            const url = String(input)
            seen.push(url)
            if (url.includes('/api/auth')) {
                return jsonResponse({ token: 'test-jwt' })
            }
            if (url.includes('/api/sessions')) {
                return jsonResponse({ sessions: [] })
            }
            return new Response(`unexpected request: ${url}`, { status: 404 })
        }))

        try {
            await runDoctorInlineMedia()
            expect(seen.some((url) => url.includes('//api/'))).toBe(false)
            expect(seen.some((url) => url.endsWith('/api/auth') || url.includes('/api/auth'))).toBe(true)
            expect(seen.some((url) => url.includes('/api/sessions'))).toBe(true)
            expect(seen.filter((url) => url.includes('/api/sessions')).every((url) => !url.includes('//api/sessions'))).toBe(true)
            const text = stripAnsi(output.join('\n'))
            const normalized = configuration.apiUrl.replace(/\/+$/, '')
            expect(text).toContain(`Hub auth: ${normalized}`)
            expect(text).not.toContain(`Hub auth: ${normalized}/`)
        } finally {
            configuration._setApiUrl(previous)
        }
    })

    it('reports media availability from an ordinary terminal when an active session has an MCP bridge', async () => {
        delete process.env.HAPI_SESSION_ID
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        stubDedicatedOnlySession({
            sessionId,
            metadata: {
                flavor: 'claude',
                name: 'mcp-bridge',
                hapiMcpUrl: 'http://127.0.0.1:4666/',
            },
            listeners: {
                'http://127.0.0.1:4666/display-links': {
                    health: { ok: true, sessionId },
                },
            },
        })

        const code = await runDoctorInlineMedia()
        const text = stripAnsi(output.join('\n'))

        expect(text).toContain('http://127.0.0.1:4666/')
        expect(text).toContain('Inline media path available')
        expect(text).not.toContain('No active session with hapiMcpUrl or hapiDisplayLinksUrl')
        expect(code).toBe(0)
    })

    it('keeps media availability when the owning link credential is rejected and an MCP bridge is advertised', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId, 'other-home-token')
        stubDedicatedOnlySession({
            sessionId,
            health: { ok: true, sessionId },
            acceptToken: 'listener-token',
            metadata: {
                flavor: 'claude',
                name: 'mcp-and-links',
                hapiMcpUrl: 'http://127.0.0.1:4666/',
                hapiDisplayLinksUrl: 'http://127.0.0.1:4555/',
            },
            listeners: {
                'http://127.0.0.1:4555/display-links': {
                    health: { ok: true, sessionId },
                    acceptToken: 'listener-token',
                },
                'http://127.0.0.1:4666/display-links': {
                    health: { ok: true, sessionId },
                    acceptToken: 'listener-token',
                },
            },
        })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toMatch(/does not accept this terminal credential/i)
            expect(text).toContain('Inline media path available')
            expect(code).toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('treats an MCP-only session as publishable when the publisher would use hapiMcpUrl', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId)
        stubDedicatedOnlySession({
            sessionId,
            metadata: {
                flavor: 'claude',
                name: 'mcp-only',
                hapiMcpUrl: 'http://127.0.0.1:4666/',
            },
            listeners: {
                'http://127.0.0.1:4666/display-links': {
                    health: { ok: true, sessionId },
                },
            },
        })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toContain('http://127.0.0.1:4666/')
            expect(text).toContain('Shell publishing is available from this terminal')
            expect(text).toContain('Inline media path available')
            expect(code).toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('falls back to the MCP listener when the dedicated display-links URL is stale', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const cred = withTerminalCredential(sessionId)
        stubDedicatedOnlySession({
            sessionId,
            metadata: {
                flavor: 'claude',
                name: 'stale-dedicated',
                hapiDisplayLinksUrl: 'http://127.0.0.1:4555/',
                hapiMcpUrl: 'http://127.0.0.1:4666/',
            },
            listeners: {
                'http://127.0.0.1:4555/display-links': { health: 'refuse' },
                'http://127.0.0.1:4666/display-links': {
                    health: { ok: true, sessionId },
                },
            },
        })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toContain('Shell publishing is available from this terminal')
            expect(text).toContain('Inline media path available')
            expect(code).toBe(0)
        } finally {
            restoreHome(cred.home, cred.previousHome)
        }
    })

    it('does not call a missing credential a rejection', async () => {
        const sessionId = '89ed118d-1111-2222-3333-444455556666'
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        const previousHome = process.env.HAPI_HOME
        const home = mkdtempSync(join(tmpdir(), 'hapi-doctor-missing-token-'))
        mkdirSync(join(home, 'sessions', sessionId), { recursive: true })
        process.env.HAPI_HOME = home
        stubDedicatedOnlySession({ sessionId, health: { ok: true, sessionId } })

        try {
            const code = await runDoctorInlineMedia()
            const text = stripAnsi(output.join('\n'))

            expect(text).toMatch(/reachable/i)
            expect(text).toMatch(/first publish will initialize the credential/i)
            expect(text).toMatch(/acceptance is unverified/i)
            expect(text).not.toMatch(/does not accept this terminal credential/i)
            expect(text).not.toContain('Inline media path available')
            expect(text).not.toContain('Shell publishing is available from this terminal')
            expect(code).not.toBe(0)
        } finally {
            restoreHome(home, previousHome)
        }
    })

    it('still reports a missing image helper script when a checkout exists but is incomplete', async () => {
        const code = await runDoctorInlineMedia()
        const text = stripAnsi(output.join('\n'))

        expect(text).toContain('Helper script (repo image shell fallback): missing:')
        expect(text).toContain('(optional outside source checkout)')
        expect(text).toContain('@modelcontextprotocol/sdk (repo image shell fallback): not found — optional outside source checkout')
        expect(text).toContain('display-links shell command: hapi display-links <href> [title]')
        expect(text).toContain('2. display-links shell (all installs, loopback POST /display-links):')
        expect(text).toContain('3. Image shell fallback unavailable (packaged install / no repo checkout)')
        // No owning session detail is available, so this is not a usable publish path.
        expect(code).not.toBe(0)
    })
})
