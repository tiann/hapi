import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readProcessStartTime } from '@/cursor/utils/cursorOverlayOwner'

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>

const harness = vi.hoisted(() => ({
    tools: new Map<string, ToolHandler>(),
    configs: new Map<string, Record<string, unknown>>(),
    transportOptions: undefined as { requestInit?: RequestInit } | undefined,
    callTool: vi.fn(async (_request: unknown) => ({
        content: [{ type: 'text', text: 'forwarded' }],
        isError: false
    }))
}))

vi.mock('@modelcontextprotocol/sdk/server/mcp.js', () => ({
    McpServer: class {
        registerTool(name: string, config: Record<string, unknown>, handler: ToolHandler): void {
            harness.tools.set(name, handler)
            harness.configs.set(name, config)
        }

        async connect(): Promise<void> {}
    }
}))

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
    StdioServerTransport: class {}
}))

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
    Client: class {
        async connect(): Promise<void> {}

        async callTool(request: unknown): Promise<unknown> {
            return harness.callTool(request)
        }
    }
}))

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({
    StreamableHTTPClientTransport: class {
        constructor(_url: URL, opts?: { requestInit?: RequestInit }) {
            harness.transportOptions = opts
        }
    }
}))

vi.mock('@/claude/utils/displayLinksAuth', async () => {
    const actual = await vi.importActual<typeof import('@/claude/utils/displayLinksAuth')>(
        '@/claude/utils/displayLinksAuth'
    )
    return {
        ...actual,
        readDisplayLinksToken: vi.fn((sessionId: string) => (
            sessionId === '2acd2599-525c-4774-825f-09ce7802549d' ? 'test-display-links-token' : null
        )),
        ensureDisplayLinksToken: vi.fn((sessionId: string) => {
            if (sessionId === '2acd2599-525c-4774-825f-09ce7802549d') {
                return 'test-display-links-token'
            }
            throw new Error(`unexpected ensureDisplayLinksToken(${sessionId})`)
        }),
    }
})

import { runHappyMcpStdioBridge } from './happyMcpStdioBridge'
import {
    DISPLAY_LINKS_MCP_AUTH_ARG,
    ensureDisplayLinksToken,
    readDisplayLinksToken,
} from '@/claude/utils/displayLinksAuth'

describe('runHappyMcpStdioBridge tool forwarding', () => {
    const previousOrigin = process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
    const previousSession = process.env.HAPI_SESSION_ID

    beforeEach(() => {
        harness.tools.clear()
        harness.configs.clear()
        harness.callTool.mockClear()
        vi.mocked(readDisplayLinksToken).mockReset()
        vi.mocked(readDisplayLinksToken).mockImplementation((sessionId: string) => (
            sessionId === '2acd2599-525c-4774-825f-09ce7802549d' ? 'test-display-links-token' : null
        ))
        vi.mocked(ensureDisplayLinksToken).mockReset()
        vi.mocked(ensureDisplayLinksToken).mockImplementation((sessionId: string) => {
            if (sessionId === '2acd2599-525c-4774-825f-09ce7802549d') {
                return 'test-display-links-token'
            }
            throw new Error(`unexpected ensureDisplayLinksToken(${sessionId})`)
        })
        // Isolate from the wrapping HAPI chat identity so overlay-target tests
        // are not skipped by an originating-session mismatch.
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        delete process.env.HAPI_SESSION_ID
    })

    afterEach(() => {
        if (previousOrigin === undefined) delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        else process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = previousOrigin
        if (previousSession === undefined) delete process.env.HAPI_SESSION_ID
        else process.env.HAPI_SESSION_ID = previousSession
    })

    it('describes display_image as user output rather than image input', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_image'
        ])

        const description = harness.configs.get('display_image')?.description
        expect(description).toContain('human user')
        expect(description).toContain('does not provide image input to the model')
        expect(description).toContain('cannot be used to read, inspect, or analyze image contents')
    })

    it('exposes concise delivery contracts for all media tools', async () => {
        await runHappyMcpStdioBridge([
            '--url', 'http://127.0.0.1:43006',
            '--tools', 'display_image,display_video,display_media'
        ])
        for (const name of ['display_image', 'display_video', 'display_media']) {
            const description = harness.configs.get(name)?.description
            expect(description).toContain('absolute filesystem path')
            expect(description).toContain('25 MiB')
            expect(description).toContain('explicit delivery preferences')
            expect(description).not.toContain('Web/PWA')
            expect(description).not.toContain('iOS')
        }
    })

    it('registers and forwards skill_lookup when the HTTP server enables it', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,list_peers,ping_peer,inspect_peer,session_job,skill_lookup'
        ])

        expect([...harness.tools.keys()].sort()).toEqual([
            'change_title',
            'display_image',
            'display_media',
            'display_video',
            'inspect_peer',
            'list_peers',
            'ping_peer',
            'session_job',
            'skill_lookup',
        ].sort())

        const handler = harness.tools.get('skill_lookup')
        expect(handler).toBeDefined()
        await expect(handler?.({ name: 'review' })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'skill_lookup',
            arguments: { name: 'review' }
        })
    })

    it('keeps skill_lookup hidden when the upstream HTTP server does not enable it', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video'
        ])

        expect([...harness.tools.keys()]).toEqual(['change_title', 'display_image', 'display_video'])
    })

    it('forwards per-session display_links and injects the local auth token', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = sessionId
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            toolName,
            '--hapi-session-id',
            sessionId,
        ])

        // Credential is loaded at call time, not during tool registration.
        expect(readDisplayLinksToken).not.toHaveBeenCalled()
        const handler = harness.tools.get(toolName)
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        await expect(handler?.({
            urls: [{ href, title: 'Issue 1516' }],
            sessionId,
        })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(readDisplayLinksToken).toHaveBeenCalledWith(sessionId)
        expect(harness.callTool).toHaveBeenCalledWith({
            name: toolName,
            arguments: {
                urls: [{ href, title: 'Issue 1516' }],
                sessionId,
                [DISPLAY_LINKS_MCP_AUTH_ARG]: 'test-display-links-token',
            }
        })
    })

    it('keeps other tools registered when the display-links token read throws', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = sessionId
        vi.mocked(readDisplayLinksToken).mockImplementation(() => {
            throw new Error('EACCES: permission denied')
        })
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            `change_title,display_image,${toolName}`,
            '--hapi-session-id',
            sessionId,
        ])
        expect(harness.tools.has('change_title')).toBe(true)
        expect(harness.tools.has('display_image')).toBe(true)
        expect(harness.tools.has(toolName)).toBe(true)
        const handler = harness.tools.get(toolName)
        await expect(handler?.({
            urls: [{ href: 'https://example.com/x' }],
            sessionId,
        })).resolves.toMatchObject({
            isError: true,
            content: [{ type: 'text', text: expect.stringMatching(/credential unavailable|EACCES/i) }],
        })
        expect(harness.callTool).not.toHaveBeenCalled()
        expect(ensureDisplayLinksToken).not.toHaveBeenCalled()
    })

    it('creates a missing display-links credential at call time without restart', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = sessionId
        vi.mocked(readDisplayLinksToken).mockReturnValue(null)
        vi.mocked(ensureDisplayLinksToken).mockReturnValue('recovered-display-links-token')
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            toolName,
            '--hapi-session-id',
            sessionId,
        ])
        const handler = harness.tools.get(toolName)
        await expect(handler?.({
            urls: [{ href: 'https://example.com/recovered' }],
            sessionId,
        })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false,
        })
        expect(readDisplayLinksToken).toHaveBeenCalledWith(sessionId)
        expect(ensureDisplayLinksToken).toHaveBeenCalledWith(sessionId)
        expect(harness.callTool).toHaveBeenCalledWith({
            name: toolName,
            arguments: {
                urls: [{ href: 'https://example.com/recovered' }],
                sessionId,
                [DISPLAY_LINKS_MCP_AUTH_ARG]: 'recovered-display-links-token',
            },
        })
    })

    it('advertises sessionId as required on the display_links schema', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = sessionId
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_links',
            '--hapi-session-id',
            sessionId,
        ])
        const schema = harness.configs.get(toolName)?.inputSchema as {
            safeParse: (v: unknown) => { success: boolean }
        }
        expect(schema.safeParse({ urls: [{ href: 'https://example.com' }] }).success).toBe(false)
        expect(schema.safeParse({ urls: [{ href: 'https://example.com' }], sessionId }).success).toBe(true)
    })

    it('registers only the bound session display_links name, not a sibling overlay name', async () => {
        const bound = '2acd2599-525c-4774-825f-09ce7802549d'
        const boundTool = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const siblingTool = 'hapi_aaaaaaaa_bbbb_cccc_dddd_eeeeeeeeeeee_display_links'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = bound
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            siblingTool,
            '--hapi-session-id',
            bound,
        ])

        expect(harness.tools.has(siblingTool)).toBe(false)
        expect(harness.tools.has(boundTool)).toBe(true)
        expect(harness.tools.has('display_links')).toBe(false)

        const handler = harness.tools.get(boundTool)
        const href = 'https://example.com/sibling'
        await expect(handler?.({
            urls: [{ href }],
            sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
        })).resolves.toMatchObject({ isError: true })
        expect(harness.callTool).not.toHaveBeenCalled()
    })

    it('does not advertise display_links when originating Cursor session differs from overlay target', async () => {
        const origin = '2acd2599-525c-4774-825f-09ce7802549d'
        const sibling = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
        const siblingTool = 'hapi_aaaaaaaa_bbbb_cccc_dddd_eeeeeeeeeeee_display_links'
        process.env.HAPI_CURSOR_ORIGIN_SESSION_ID = origin
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            siblingTool,
            '--hapi-session-id',
            sibling,
        ])
        expect(harness.tools.has(siblingTool)).toBe(false)
        expect([...harness.tools.keys()].some((name) => name.endsWith('_display_links'))).toBe(false)
        expect(harness.callTool).not.toHaveBeenCalled()
        expect(readDisplayLinksToken).not.toHaveBeenCalled()
    })

    it('does not advertise or load credentials when Cursor origin stamp is missing', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        // HAPI_SESSION_ID alone must not open the gate (no ORIGIN fallback).
        process.env.HAPI_SESSION_ID = sessionId
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            toolName,
            '--hapi-session-id',
            sessionId,
        ])
        expect(harness.tools.has(toolName)).toBe(false)
        expect([...harness.tools.keys()].some((name) => name.endsWith('_display_links'))).toBe(false)
        expect(readDisplayLinksToken).not.toHaveBeenCalled()
    })

    function processStartTime(pid: number): string {
        return readProcessStartTime(pid) ?? ''
    }

    function spawnIdleChild(): ChildProcess {
        return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    }

    function mismatchedStart(start: string): string {
        return `${start}-recycled`
    }

    function restoreOverlayEnv(previous: {
        pid: string | undefined
        start: string | undefined
        home: string | undefined
    }): void {
        if (previous.pid === undefined) delete process.env.HAPI_MCP_OVERLAY_PID
        else process.env.HAPI_MCP_OVERLAY_PID = previous.pid
        if (previous.start === undefined) delete process.env.HAPI_MCP_OVERLAY_PID_START
        else process.env.HAPI_MCP_OVERLAY_PID_START = previous.start
        if (previous.home === undefined) delete process.env.HAPI_MCP_OVERLAY_HOME
        else process.env.HAPI_MCP_OVERLAY_HOME = previous.home
    }

    it('advertises display_links when origin is absent and the overlay owner is a live ancestor', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const previous = {
            pid: process.env.HAPI_MCP_OVERLAY_PID,
            start: process.env.HAPI_MCP_OVERLAY_PID_START,
            home: process.env.HAPI_MCP_OVERLAY_HOME,
        }
        const configuredHome = '/tmp/Jane Doe/.hapi'
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        process.env.HAPI_MCP_OVERLAY_PID = String(process.ppid)
        process.env.HAPI_MCP_OVERLAY_PID_START = processStartTime(process.ppid)
        process.env.HAPI_MCP_OVERLAY_HOME = configuredHome
        try {
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                toolName,
                '--hapi-session-id',
                sessionId,
            ])
            expect(harness.tools.has(toolName)).toBe(true)
            const handler = harness.tools.get(toolName)
            await expect(handler?.({
                urls: [{ href: 'https://example.com/configured-home' }],
                sessionId,
            })).resolves.toEqual({
                content: [{ type: 'text', text: 'forwarded' }],
                isError: false,
            })
            expect(readDisplayLinksToken).toHaveBeenCalledWith(sessionId, configuredHome)
        } finally {
            restoreOverlayEnv(previous)
        }
    })

    it('withholds display_links when origin is absent and the configured overlay home is missing', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const previous = {
            pid: process.env.HAPI_MCP_OVERLAY_PID,
            start: process.env.HAPI_MCP_OVERLAY_PID_START,
            home: process.env.HAPI_MCP_OVERLAY_HOME,
        }
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        process.env.HAPI_MCP_OVERLAY_PID = String(process.ppid)
        process.env.HAPI_MCP_OVERLAY_PID_START = processStartTime(process.ppid)
        delete process.env.HAPI_MCP_OVERLAY_HOME
        try {
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                toolName,
                '--hapi-session-id',
                sessionId,
            ])
            expect(harness.tools.has(toolName)).toBe(false)
            expect(readDisplayLinksToken).not.toHaveBeenCalled()
        } finally {
            restoreOverlayEnv(previous)
        }
    })

    it('withholds display_links from a sibling loader whose overlay owner is not an ancestor', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const previous = {
            pid: process.env.HAPI_MCP_OVERLAY_PID,
            start: process.env.HAPI_MCP_OVERLAY_PID_START,
            home: process.env.HAPI_MCP_OVERLAY_HOME,
        }
        const child = spawnIdleChild()
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        try {
            expect(child.pid).toBeTypeOf('number')
            process.env.HAPI_MCP_OVERLAY_PID = String(child.pid)
            process.env.HAPI_MCP_OVERLAY_PID_START = processStartTime(child.pid!)
            process.env.HAPI_MCP_OVERLAY_HOME = '/tmp/Jane Doe/.hapi'
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                toolName,
                '--hapi-session-id',
                sessionId,
            ])
            expect(harness.tools.has(toolName)).toBe(false)
            expect(readDisplayLinksToken).not.toHaveBeenCalled()
        } finally {
            child.kill('SIGTERM')
            restoreOverlayEnv(previous)
        }
    })

    it('withholds display_links when the overlay pid was recycled', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const previous = {
            pid: process.env.HAPI_MCP_OVERLAY_PID,
            start: process.env.HAPI_MCP_OVERLAY_PID_START,
            home: process.env.HAPI_MCP_OVERLAY_HOME,
        }
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        process.env.HAPI_MCP_OVERLAY_PID = String(process.ppid)
        process.env.HAPI_MCP_OVERLAY_PID_START = mismatchedStart(processStartTime(process.ppid))
        process.env.HAPI_MCP_OVERLAY_HOME = '/tmp/Jane Doe/.hapi'
        try {
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                toolName,
                '--hapi-session-id',
                sessionId,
            ])
            expect(harness.tools.has(toolName)).toBe(false)
            expect(readDisplayLinksToken).not.toHaveBeenCalled()
        } finally {
            restoreOverlayEnv(previous)
        }
    })

    it('keeps the startup ancestry decision for later display_links calls', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const previous = {
            pid: process.env.HAPI_MCP_OVERLAY_PID,
            start: process.env.HAPI_MCP_OVERLAY_PID_START,
            home: process.env.HAPI_MCP_OVERLAY_HOME,
        }
        const configuredHome = '/tmp/Jane Doe/.hapi'
        delete process.env.HAPI_CURSOR_ORIGIN_SESSION_ID
        process.env.HAPI_MCP_OVERLAY_PID = String(process.ppid)
        process.env.HAPI_MCP_OVERLAY_PID_START = processStartTime(process.ppid)
        process.env.HAPI_MCP_OVERLAY_HOME = configuredHome
        try {
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                toolName,
                '--hapi-session-id',
                sessionId,
            ])
            expect(harness.tools.has(toolName)).toBe(true)
            process.env.HAPI_MCP_OVERLAY_PID_START = mismatchedStart(processStartTime(process.ppid))
            const handler = harness.tools.get(toolName)
            await expect(handler?.({
                urls: [{ href: 'https://example.com/cached-ancestry' }],
                sessionId,
            })).resolves.toEqual({
                content: [{ type: 'text', text: 'forwarded' }],
                isError: false,
            })
            expect(readDisplayLinksToken).toHaveBeenCalledWith(sessionId, configuredHome)
        } finally {
            restoreOverlayEnv(previous)
        }
    })

    it('does not read the credential after the overlay owner ends', async () => {
        const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
        const toolName = 'hapi_2acd2599_525c_4774_825f_09ce7802549d_display_links'
        const home = mkdtempSync(join(tmpdir(), 'hapi overlay owner '))
        const cliEntry = join(import.meta.dirname, '..', 'index.ts')
        const ownerScript = join(home, 'owner.mjs')
        writeFileSync(ownerScript, `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  const nl = buf.indexOf('\\n')
  if (nl < 0 || process.env.HAPI_OWNER_STARTED === '1') return
  process.env.HAPI_OWNER_STARTED = '1'
  const start = buf.slice(0, nl)
  const child = spawn('bun', [process.env.HAPI_BRIDGE_ENTRY, 'mcp', '--url', process.env.HAPI_BRIDGE_URL, '--tools', process.env.HAPI_BRIDGE_TOOL, '--hapi-session-id', process.env.HAPI_BRIDGE_SESSION], {
    stdio: [3, 4, 2],
    env: {
      ...process.env,
      HAPI_MCP_OVERLAY_PID: String(process.pid),
      HAPI_MCP_OVERLAY_PID_START: start,
      HAPI_MCP_OVERLAY_HOME: process.env.HAPI_BRIDGE_HOME,
    },
  })
  writeFileSync(process.env.HAPI_BRIDGE_PID_FILE, String(child.pid))
  child.on('exit', (code) => process.exit(code ?? 0))
})
setInterval(() => {}, 1000)
`)
        const hits: string[] = []
        const server = createServer((req, res) => {
            hits.push(req.url ?? '')
            res.statusCode = 500
            res.end('unexpected')
        })
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
        const address = server.address()
        const port = typeof address === 'object' && address ? address.port : 0
        const owner = spawn(process.execPath, [ownerScript], {
            stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
            env: {
                ...process.env,
                HAPI_BRIDGE_ENTRY: cliEntry,
                HAPI_BRIDGE_URL: `http://127.0.0.1:${port}/`,
                HAPI_BRIDGE_TOOL: toolName,
                HAPI_BRIDGE_SESSION: sessionId,
                HAPI_BRIDGE_HOME: home,
                HAPI_BRIDGE_PID_FILE: join(home, 'bridge.pid'),
                HAPI_CURSOR_ORIGIN_SESSION_ID: '',
            },
        })
        const bridgeOut = owner.stdio[4] as Readable | null
        const bridgeIn = owner.stdio[3] as Writable | null
        const lines: string[] = []
        let pending = ''
        bridgeOut?.setEncoding('utf8')
        bridgeOut?.on('data', (chunk: string) => {
            pending += chunk
            let idx = pending.indexOf('\n')
            while (idx >= 0) {
                lines.push(pending.slice(0, idx))
                pending = pending.slice(idx + 1)
                idx = pending.indexOf('\n')
            }
        })
        const waitForId = async (id: number, timeoutMs = 15000): Promise<Record<string, unknown>> => {
            const start = Date.now()
            while (Date.now() - start < timeoutMs) {
                for (const line of lines) {
                    try {
                        const msg = JSON.parse(line) as { id?: number }
                        if (msg.id === id) return msg as Record<string, unknown>
                    } catch {
                        // Ignore incomplete or non-JSON bridge output.
                    }
                }
                await new Promise((resolve) => setTimeout(resolve, 40))
            }
            throw new Error(`timed out waiting for MCP response ${id}: ${lines.join(' | ')} stderr=${''}`)
        }
        try {
            expect(owner.pid).toBeTypeOf('number')
            const start = readProcessStartTime(owner.pid!)
            expect(start).toBeTruthy()
            owner.stdin?.write(`${start}\n`)
            bridgeIn?.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2024-11-05',
                    capabilities: {},
                    clientInfo: { name: 'owner-death', version: '0' },
                },
            })}\n`)
            await waitForId(1)
            bridgeIn?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
            bridgeIn?.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
            const listed = await waitForId(2)
            const tools = ((listed.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((tool) => tool.name)
            expect(tools).toContain(toolName)
            const exited = new Promise<void>((resolve) => owner.once('exit', () => resolve()))
            owner.kill('SIGTERM')
            await exited
            bridgeIn?.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: 3,
                method: 'tools/call',
                params: {
                    name: toolName,
                    arguments: {
                        urls: [{ href: 'https://example.com/owner-ended', title: 'Owner ended' }],
                        sessionId,
                    },
                },
            })}\n`)
            const called = await waitForId(3)
            const result = called.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
            expect(result?.isError).toBe(true)
            expect(result?.content?.[0]?.text ?? '').toContain('withheld')
            expect(existsSync(join(home, 'sessions', sessionId, 'display-links.token'))).toBe(false)
            expect(hits).toEqual([])
        } finally {
            if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGTERM')
            const pidFile = join(home, 'bridge.pid')
            if (existsSync(pidFile)) {
                const bridgePid = Number(readFileSync(pidFile, 'utf8').trim())
                if (Number.isSafeInteger(bridgePid) && bridgePid > 0) {
                    try { process.kill(bridgePid, 'SIGTERM') } catch { /* already exited */ }
                }
            }
            await new Promise<void>((resolve) => server.close(() => resolve()))
            rmSync(home, { recursive: true, force: true })
        }
    }, 20000)

    it('refuses display_links without a bound session id', async () => {
        const previous = process.env.HAPI_SESSION_ID
        delete process.env.HAPI_SESSION_ID
        try {
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                'display_links',
            ])
            expect(harness.tools.has('display_links')).toBe(false)
            expect([...harness.tools.keys()].some((name) => name.endsWith('_display_links'))).toBe(false)
        } finally {
            if (previous === undefined) delete process.env.HAPI_SESSION_ID
            else process.env.HAPI_SESSION_ID = previous
        }
    })

    it('sends the --credential-file credential, and only to the server it belongs to', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hapi-bridge-token-'))
        const credentialFile = join(home, 'mcp-server.json')
        writeFileSync(credentialFile, JSON.stringify({ url: 'http://127.0.0.1:43006/', token: 'session-token' }))
        const call = async (url: string) => {
            harness.transportOptions = undefined
            await runHappyMcpStdioBridge(['--url', url, '--credential-file', credentialFile, '--tools', 'change_title'])
            return harness.tools.get('change_title')?.({ title: 'x' })
        }
        try {
            await expect(call('http://127.0.0.1:43006')).resolves.toMatchObject({ isError: false })
            expect(harness.transportOptions).toEqual({
                requestInit: { redirect: 'error', headers: { Authorization: 'Bearer session-token' } },
            })
            await expect(call('http://127.0.0.1:43007')).resolves.toMatchObject({ isError: true })
            expect(harness.transportOptions).toBeUndefined()
        } finally {
            rmSync(home, { recursive: true, force: true })
        }
    })

    it('forwards display_media arguments unchanged', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'display_media'
        ])

        const handler = harness.tools.get('display_media')
        await expect(handler?.({ path: '/tmp/sample.wav', title: 'sample.wav' })).resolves.toEqual({
            content: [{ type: 'text', text: 'forwarded' }],
            isError: false
        })
        expect(harness.callTool).toHaveBeenCalledWith({
            name: 'display_media',
            arguments: { path: '/tmp/sample.wav', title: 'sample.wav' }
        })
    })

    it('omits link_pr from standalone defaults (awareness opt-in)', async () => {
        await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006'])

        // Defaults include peer + session_job tools from upstream; link_pr stays opt-in.
        expect([...harness.tools.keys()].sort()).toEqual([
            'change_title',
            'display_image',
            'display_media',
            'display_video',
            'inspect_peer',
            'list_peers',
            'ping_peer',
            'search_peers',
            'session_job',
            'session_waiting',
            'spawn_peer',
        ].sort())
        expect(harness.tools.has('link_pr')).toBe(false)
    })

    it('registers ping_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,ping_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer'
        ])
    })

    it('registers session_job when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,list_peers,ping_peer,inspect_peer,session_job'
        ])

        expect([...harness.tools.keys()].sort()).toEqual([
            'change_title',
            'display_image',
            'inspect_peer',
            'list_peers',
            'ping_peer',
            'session_job',
        ].sort())
    })

    it.each(['auto', 'queue', 'steer'])('advertises and forwards ping_peer delivery mode %s', async (deliveryMode) => {
        await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006', '--tools', 'ping_peer'])
        const schema = harness.configs.get('ping_peer')?.inputSchema as {
            parse(input: unknown): unknown
            shape: { deliveryMode: { description?: string } }
        }
        const args = { sessionIdPrefix: 'peer-id', message: 'hello', deliveryMode }
        expect(schema.shape.deliveryMode.description).toContain('auto (default)')
        expect(harness.configs.get('ping_peer')?.description).not.toContain('auto (default)')
        expect(schema.parse(args)).toEqual(args)
        expect(() => schema.parse({ ...args, deliveryMode: 'interrupt' })).toThrow()
        await harness.tools.get('ping_peer')?.(args)
        expect(harness.callTool).toHaveBeenCalledWith({ name: 'ping_peer', arguments: args })
    })

    it('registers inspect_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,ping_peer,inspect_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer'
        ])
    })
    it('registers spawn_peer when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,spawn_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'spawn_peer'
        ])
    })

    it('registers list_peers when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,display_image,display_video,display_media,list_peers,ping_peer,inspect_peer'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'ping_peer',
            'inspect_peer',
            'list_peers',
        ])
    })

    it('registers search_peers when included in --tools', async () => {
        await runHappyMcpStdioBridge([
            '--url',
            'http://127.0.0.1:43006',
            '--tools',
            'change_title,search_peers'
        ])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'search_peers',
        ])
    })


    it('hides peer tools under HAPI_DISABLE_PEER_TOOLS even when listed in --tools', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        try {
            await runHappyMcpStdioBridge([
                '--url',
                'http://127.0.0.1:43006',
                '--tools',
                'change_title,list_peers,search_peers,ping_peer,inspect_peer,spawn_peer'
            ])

            expect([...harness.tools.keys()]).toEqual(['change_title'])
        } finally {
            delete process.env.HAPI_DISABLE_PEER_TOOLS
        }
    })

    it('drops peer tools from the default tool list under HAPI_DISABLE_PEER_TOOLS', async () => {
        // No --tools: the bridge seeds its default list, which includes the
        // peer tools. Positive control first so the disabled run below proves
        // filtering rather than an empty seed.
        await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006'])

        expect([...harness.tools.keys()]).toEqual([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'session_job',
            'session_waiting',
            'ping_peer',
            'spawn_peer',
            'inspect_peer',
            'list_peers',
            'search_peers',
        ])

        harness.tools.clear()
        harness.configs.clear()

        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        try {
            await runHappyMcpStdioBridge(['--url', 'http://127.0.0.1:43006'])

            // session_job / session_waiting are own-session — kept when peer tools are stripped.
            expect([...harness.tools.keys()]).toEqual([
                'change_title',
                'display_image',
                'display_video',
                'display_media',
                'session_job',
                'session_waiting',
            ])
        } finally {
            delete process.env.HAPI_DISABLE_PEER_TOOLS
        }
    })
})
