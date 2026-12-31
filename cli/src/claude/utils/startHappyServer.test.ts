import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { upsertSessionExternalRef } from '@/api/upsertSessionExternalRef'
import { fetchGithubPrAwarenessEnabled } from '@/api/fetchGithubPrAwareness'
import * as peerMessages from '@/modules/pingPeer/pingPeer'
import * as peerSpawn from '@/modules/spawnPeer/spawnPeer'
import {
    applyHubAgentTitlePolicy,
    resetAgentTitlePolicyForTests
} from '@/modules/common/agentTitlePolicy'
import { startDisplayLinksLoopback, startHappyServer, toClaudeAllowedHapiMcpTools } from './startHappyServer'

vi.mock('@/api/upsertSessionExternalRef', () => ({
    upsertSessionExternalRef: vi.fn()
}))

vi.mock('@/api/fetchGithubPrAwareness', () => ({
    fetchGithubPrAwarenessEnabled: vi.fn(async () => false)
}))

const mockUpsertSessionExternalRef = vi.mocked(upsertSessionExternalRef)
const mockFetchGithubPrAwarenessEnabled = vi.mocked(fetchGithubPrAwarenessEnabled)

function mcpTransport(server: { url: string; token: string }): StreamableHTTPClientTransport {
    return new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: `Bearer ${server.token}` } },
    })
}

type ToolResult = {
    content?: Array<{ type: string; text?: string }>
    isError?: boolean
}

describe('startHappyServer skill_lookup', () => {
    const originalHome = process.env.HOME
    let sandboxDir: string
    let workingDirectory: string
    let client: Client | null
    let stopServer: (() => void) | null
    let sendAgentMessage: ReturnType<typeof vi.fn>

    beforeEach(async () => {
        sandboxDir = await mkdtemp(join(tmpdir(), 'hapi-skill-mcp-'))
        workingDirectory = join(sandboxDir, 'repo')
        process.env.HOME = join(sandboxDir, 'home')
        await mkdir(join(workingDirectory, '.git'), { recursive: true })
        await mkdir(process.env.HOME, { recursive: true })
        client = null
        stopServer = null
    })

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        if (originalHome === undefined) {
            delete process.env.HOME
        } else {
            process.env.HOME = originalHome
        }
        await rm(sandboxDir, { recursive: true, force: true })
    })

    async function connect(enableSkillLookup = true): Promise<Client> {
        sendAgentMessage = vi.fn()
        const sessionClient = {
            sessionId: 'parent-id',
            getMetadata: () => ({ name: 'Parent', path: workingDirectory, flavor: 'codex' }),
            updateMetadata: vi.fn(),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn(),
            trackPeerReplyWait: (wait: Promise<unknown>) => wait
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, enableSkillLookup
            ? {
                enableLinkPr: false,
                skillLookup: {
                    workingDirectory,
                    flavor: 'opencode'
                }
            }
            : { enableLinkPr: false })
        stopServer = server.stop

        client = new Client(
            { name: 'hapi-skill-lookup-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(mcpTransport(server))
        return client
    }

    it('returns a discovered SKILL.md body', async () => {
        const skillDir = join(workingDirectory, '.agents', 'skills', 'review')
        await mkdir(skillDir, { recursive: true })
        await writeFile(join(skillDir, 'SKILL.md'), [
            '---',
            'name: review',
            'description: Review changes safely',
            '---',
            '',
            '# Review instructions',
            '',
            'Inspect the diff before editing.'
        ].join('\n'))

        const mcp = await connect()
        const result = await mcp.callTool({
            name: 'skill_lookup',
            arguments: { name: 'review' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Skill: review')
        expect(result.content?.[0]?.text).toContain('Description: Review changes safely')
        expect(result.content?.[0]?.text).toContain('# Review instructions')
    })

    it('returns a tool error for an unknown skill', async () => {
        const mcp = await connect()
        const result = await mcp.callTool({
            name: 'skill_lookup',
            arguments: { name: 'missing' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('Skill not found: missing')
    })

    it('does not expose the fallback tool to native-skill sessions', async () => {
        const mcp = await connect(false)
        const tools = await mcp.listTools()

        expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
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
        ])
    })

    it('invokes onChangeTitle when change_title succeeds', async () => {
        sendAgentMessage = vi.fn()
        const sessionClient = {
            updateMetadata: vi.fn(),
            refreshMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => null),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const onChangeTitle = vi.fn()
        const server = await startHappyServer(sessionClient, { onChangeTitle })
        stopServer = server.stop
        const mcp = new Client({ name: 'hapi-test', version: '1.0.0' })
        client = mcp
        await mcp.connect(mcpTransport(server))

        await mcp.callTool({
            name: 'change_title',
            arguments: { title: '  Manual\n Title  ' }
        })

        expect(onChangeTitle).toHaveBeenCalledWith('Manual Title')
        expect(sessionClient.flushMetadata).toHaveBeenCalledTimes(2)
    })

    it('does not invoke onChangeTitle when the metadata update fails', async () => {
        sendAgentMessage = vi.fn()
        const updateMetadata = vi.fn()
        const sessionClient = {
            updateMetadata,
            refreshMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => null),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const onChangeTitle = vi.fn()
        const server = await startHappyServer(sessionClient, { onChangeTitle })
        stopServer = server.stop
        const mcp = new Client({ name: 'hapi-test', version: '1.0.0' })
        client = mcp
        await mcp.connect(mcpTransport(server))

        updateMetadata.mockImplementation(() => { throw new Error('update failed') })
        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: 'Manual Title' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(onChangeTitle).not.toHaveBeenCalled()
    })

    it.each([
        { title: '   ', options: {}, isError: true },
        { title: 'Child Title', options: { emitTitleSummary: false }, isError: false }
    ])('does not rename or mark manual precedence for $title with $options', async ({ title, options, isError }) => {
        const updateMetadata = vi.fn()
        const sessionClient = {
            updateMetadata,
            refreshMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => null),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const onChangeTitle = vi.fn()
        const server = await startHappyServer(sessionClient, { ...options, onChangeTitle })
        stopServer = server.stop
        client = new Client({ name: 'hapi-title-test', version: '1.0.0' })
        await client.connect(mcpTransport(server))

        updateMetadata.mockClear()
        const result = await client.callTool({ name: 'change_title', arguments: { title } }) as ToolResult

        expect(result.isError).toBe(isError)
        expect(updateMetadata).not.toHaveBeenCalled()
        expect(onChangeTitle).not.toHaveBeenCalled()
    })

    it('describes display_image as user output rather than image input', async () => {
        const mcp = await connect(false)
        const tools = await mcp.listTools()
        const displayImage = tools.tools.find((tool) => tool.name === 'display_image')

        expect(displayImage?.description).toContain('human user')
        expect(displayImage?.description).toContain('does not provide image input to the model')
        expect(displayImage?.description).toContain('cannot be used to read, inspect, or analyze image contents')
    })

    it('exposes concise delivery contracts for all media tools', async () => {
        const mcp = await connect(false)
        const { tools } = await mcp.listTools()
        for (const name of ['display_image', 'display_video', 'display_media']) {
            const description = tools.find(tool => tool.name === name)?.description
            expect(description).toContain('absolute filesystem path')
            expect(description).toContain('25 MiB')
            expect(description).toContain('explicit delivery preferences')
            expect(description).not.toContain('Web/PWA')
            expect(description).not.toContain('iOS')
        }
    })

    it.each([
        [undefined, 'accepted'],
        [undefined, 'steered'],
        ['auto', 'accepted'],
        ['auto', 'steered'],
        ['auto', 'invoked'],
        ['queue', 'accepted'],
        ['steer', 'steered'],
        ['steer', 'invoked']
    ] as const)('forwards ping_peer mode %s and reports %s through MCP', async (deliveryMode, delivery) => {
        const ping = vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({
            sessionId: 'peer-id', name: 'Peer', resumed: false,
            localId: 'ping-peer-test', delivery
        })
        try {
            const mcp = await connect(false)
            const tools = await mcp.listTools()
            const tool = tools.tools.find((entry) => entry.name === 'ping_peer')
            expect(tool?.inputSchema.properties?.deliveryMode).toMatchObject({
                enum: ['auto', 'queue', 'steer'],
                description: expect.stringContaining('auto (default)')
            })
            expect(tool?.description).not.toContain('auto (default)')
            const result = await mcp.callTool({
                name: 'ping_peer',
                arguments: { sessionIdPrefix: 'peer-id', message: 'hello', ...(deliveryMode ? { deliveryMode } : {}) }
            }) as ToolResult
            expect(result.isError).toBe(false)
            expect(ping).toHaveBeenCalledWith({ sessionIdPrefix: 'peer-id', message: 'hello', callerSessionId: 'parent-id', deliveryMode, wake: false })
            expect(result.content?.[0]?.text).toBe(delivery === 'accepted'
                ? 'Accepted for peer-id (Peer) localId=ping-peer-test — delivery shows in the recipient chat when its runtime consumes it'
                : `${delivery} to peer-id (Peer) localId=ping-peer-test`)
        } finally {
            ping.mockRestore()
        }
    })

    it.each([
        'steer not attempted: target is idle',
        'steer rejected by hub: Session not found',
        'steer not confirmed; delivery unresolved: Steer outcome is being reconciled'
    ])('appends the auto steer note to an accepted ping_peer receipt without claiming nothing was sent: %s', async (steerNote) => {
        const ping = vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({
            sessionId: 'peer-id', name: 'Peer', resumed: false,
            localId: 'ping-peer-test', delivery: 'accepted', steerNote
        })
        try {
            const mcp = await connect(false)
            const result = await mcp.callTool({
                name: 'ping_peer', arguments: { sessionIdPrefix: 'peer-id', message: 'hello' }
            }) as ToolResult
            expect(result.isError).toBe(false)
            expect(result.content?.[0]?.text).toBe(
                `Accepted for peer-id (Peer) localId=ping-peer-test — delivery shows in the recipient chat when its runtime consumes it (${steerNote})`)
            expect(result.content?.[0]?.text).not.toMatch(/no message sent/i)
        } finally {
            ping.mockRestore()
        }
    })

    it('forwards ping_peer wake only when explicitly requested', async () => {
        const ping = vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({
            sessionId: 'peer-id', name: 'Peer', resumed: true,
            localId: 'ping-peer-test', delivery: 'accepted'
        })
        try {
            const mcp = await connect(false)
            const tools = await mcp.listTools()
            const tool = tools.tools.find((entry) => entry.name === 'ping_peer')
            expect(tool?.inputSchema.properties?.wake).toMatchObject({ type: 'boolean' })
            expect(tool?.description).toContain('Never broadcast')
            const result = await mcp.callTool({
                name: 'ping_peer',
                arguments: { sessionIdPrefix: 'peer-id', message: 'take over the build', wake: true }
            }) as ToolResult
            expect(result.isError).toBe(false)
            expect(ping).toHaveBeenCalledWith({
                sessionIdPrefix: 'peer-id', message: 'take over the build', callerSessionId: 'parent-id', deliveryMode: undefined, wake: true
            })
            expect(result.content?.[0]?.text).toContain('(resumed)')
        } finally {
            ping.mockRestore()
        }
    })

    it('forwards inspect_peer through MCP and returns the formatted report', async () => {
        const inspect = vi.spyOn(peerMessages, 'inspectPeer').mockResolvedValue({} as Awaited<ReturnType<typeof peerMessages.inspectPeer>>)
        const format = vi.spyOn(peerMessages, 'formatInspectPeerReport').mockReturnValue('INSPECT REPORT')
        try {
            const mcp = await connect(false)
            const result = await mcp.callTool({
                name: 'inspect_peer',
                arguments: { sessionIdPrefix: 'peer-id', messageLimit: 12 },
            }) as ToolResult
            expect(inspect).toHaveBeenCalledWith({ sessionIdPrefix: 'peer-id', messageLimit: 12 })
            expect(format).toHaveBeenCalledOnce()
            expect(result.isError).toBe(false)
            expect(result.content?.[0]?.text).toBe('INSPECT REPORT')
        } finally {
            inspect.mockRestore()
            format.mockRestore()
        }
    })

    it('lists active peers by default and forwards includeInactive', async () => {
        const list = vi.spyOn(peerMessages, 'listPeerSessions').mockResolvedValue([])
        try {
            const mcp = await connect(false)
            await mcp.callTool({ name: 'list_peers', arguments: {} })
            expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeInactive: false }))
            await mcp.callTool({ name: 'list_peers', arguments: { includeInactive: true } })
            expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeInactive: true }))
        } finally {
            list.mockRestore()
        }
    })

    it('rejects invalid ping_peer delivery modes at the MCP boundary', async () => {
        const ping = vi.spyOn(peerMessages, 'pingPeer')
        try {
            const mcp = await connect(false)
            const result = await mcp.callTool({
                name: 'ping_peer', arguments: { sessionIdPrefix: 'peer-id', message: 'hello', deliveryMode: 'interrupt' }
            }) as ToolResult
            expect(result.isError).toBe(true)
            expect(ping).not.toHaveBeenCalled()
        } finally {
            ping.mockRestore()
        }
    })

    it('forwards the spawned peer\'s reply when waitForReply is set', async () => {
        const spawn = vi.spyOn(peerSpawn, 'spawnPeer').mockResolvedValue({
            sessionId: 'child-id', name: 'Worker', localId: 'ping-peer-1', flavor: 'codex'
        })
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue()
        try {
            const mcp = await connect(false)
            const result = await mcp.callTool({
                name: 'spawn_peer',
                arguments: { directory: '/srv/project', message: 'Run the tests', waitForReply: true },
            }) as ToolResult
            expect(result.content?.[0]?.text).toBe('Spawned child-id (Worker); its reply will be posted here')
            expect(forward).toHaveBeenCalledWith({ peerSessionId: 'child-id', taskLocalId: 'ping-peer-1', callerSessionId: 'parent-id' })
        } finally {
            spawn.mockRestore()
            forward.mockRestore()
        }
    })

    it('forwards cross-machine spawn settings with the calling session identity and cwd', async () => {
        const spawn = vi.spyOn(peerSpawn, 'spawnPeer').mockResolvedValue({
            sessionId: 'child-id', name: 'Worker', flavor: 'codex'
        })
        try {
            const mcp = await connect(false)
            const result = await mcp.callTool({
                name: 'spawn_peer',
                arguments: {
                    directory: '/srv/project',
                    message: 'Run the tests',
                    machine: 'remote-host',
                    agent: 'codex',
                    model: 'gpt-5.6-sol',
                    effort: 'high',
                    permissionMode: 'default',
                },
            }) as ToolResult
            expect(result.isError).toBe(false)
            expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
                directory: '/srv/project',
                cwd: workingDirectory,
                message: 'Run the tests',
                machine: 'remote-host',
                agent: 'codex',
                model: 'gpt-5.6-sol',
                effort: 'high',
                permissionMode: 'default',
                parent: { sessionId: 'parent-id', name: 'Parent', agentSessionId: null },
                requireParent: true,
            }))
        } finally {
            spawn.mockRestore()
        }
    })

    it('displays audio through display_media and emits a generated media message', async () => {
        const path = join(sandboxDir, 'sample.wav')
        await writeFile(path, Buffer.from('RIFFxxxxWAVE'))
        const mcp = await connect(false)

        const result = await mcp.callTool({
            name: 'display_media',
            arguments: { path, title: 'sample.wav' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed media: sample.wav')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'generated-image',
            fileName: 'sample.wav',
            mimeType: 'audio/wav',
            source: { ingress: 'mcp', toolName: 'display_media' }
        }))
    })

    it('preserves the source extension when display_media title omits one', async () => {
        const path = join(sandboxDir, 'plan-a.zip')
        await writeFile(path, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
        const mcp = await connect(false)

        const result = await mcp.callTool({
            name: 'display_media',
            arguments: { path, title: 'Cursor Plan A Markdown 导出' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed media: Cursor Plan A Markdown 导出.zip')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'generated-image',
            fileName: 'Cursor Plan A Markdown 导出.zip',
            mimeType: 'application/octet-stream',
            source: { ingress: 'mcp', toolName: 'display_media' }
        }))
    })

    it('does not expose change_title when native ACP titles are enabled', async () => {
        const sessionClient = {
            sessionId: 'test-session-id',
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, { enableChangeTitle: false, enableLinkPr: false })
        stopServer = server.stop
        const mcp = new Client({ name: 'hapi-test', version: '1.0.0' })
        client = mcp

        await mcp.connect(mcpTransport(server))
        const tools = await mcp.listTools()

        expect(server.toolNames).toEqual([
            'display_image',
            'display_video',
            'display_media',
            'list_peers',
            'search_peers',
            'ping_peer',
            'inspect_peer',
            'spawn_peer',
            'session_job',
            'session_waiting',
        ])
        expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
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
        ])
    })

})

describe('startHappyServer link_pr', () => {
    let stopServer: (() => void) | null
    let mcp: Client | null

    afterEach(async () => {
        await mcp?.close()
        stopServer?.()
        mcp = null
        stopServer = null
        mockUpsertSessionExternalRef.mockReset()
    })

    async function connectWithClient(sessionClient: ApiSessionClient): Promise<Client> {
        const server = await startHappyServer(sessionClient, { enableChangeTitle: false, enableLinkPr: true })
        stopServer = server.stop
        mcp = new Client({ name: 'hapi-link-pr-test', version: '1.0.0' })
        await mcp.connect(mcpTransport(server))
        return mcp
    }

    it('reports success when hub upsert persists the ref', async () => {
        const linkedRef = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1163,
            url: 'https://github.com/tiann/hapi/pull/1163',
            role: 'primary' as const,
            source: 'agent' as const,
            linkedAt: 1_700_000_000_000
        }
        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: true,
            status: 200,
            externalRefs: [linkedRef]
        })
        const sessionClient = {
            sessionId: 'sess-1',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [linkedRef] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const client = await connectWithClient(sessionClient)
        const result = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/1163' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Linked tiann/hapi#1163')
        expect(mockUpsertSessionExternalRef).toHaveBeenCalledWith('sess-1', expect.objectContaining({
            repo: 'tiann/hapi',
            number: 1163
        }))
        expect(sessionClient.flushMetadata).not.toHaveBeenCalled()
    })

    it('forwards Enterprise PR URLs to the hub unchanged', async () => {
        const linkedRef = {
            kind: 'github_pr' as const,
            repo: 'owner/repo',
            number: 42,
            url: 'https://acme.ghe.com/owner/repo/pull/42',
            role: 'primary' as const,
            source: 'agent' as const,
            linkedAt: 1
        }
        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: true,
            status: 200,
            externalRefs: [linkedRef]
        })
        const sessionClient = {
            sessionId: 'sess-ghes',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [linkedRef] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const client = await connectWithClient(sessionClient)
        const result = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://acme.ghe.com/owner/repo/pull/42' }
        }) as ToolResult

        expect(result.isError).toBeFalsy()
        expect(mockUpsertSessionExternalRef).toHaveBeenCalledWith('sess-ghes', expect.objectContaining({
            repo: 'owner/repo',
            number: 42,
            url: 'https://acme.ghe.com/owner/repo/pull/42'
        }))
    })

    it('upserts without wiping other github_pr refs', async () => {
        const existing = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 100,
            url: 'https://github.com/tiann/hapi/pull/100',
            role: 'primary' as const,
            source: 'user' as const,
            linkedAt: 1
        }
        const secondary = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1163,
            url: 'https://github.com/tiann/hapi/pull/1163',
            role: 'secondary' as const,
            source: 'agent' as const,
            linkedAt: 2
        }
        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: true,
            status: 200,
            externalRefs: [existing, secondary]
        })
        const sessionClient = {
            sessionId: 'sess-1',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [existing, secondary] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const client = await connectWithClient(sessionClient)
        const result = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/1163', role: 'secondary' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(mockUpsertSessionExternalRef).toHaveBeenCalledWith('sess-1', expect.objectContaining({
            repo: 'tiann/hapi',
            number: 1163,
            role: 'secondary'
        }))
        expect(sessionClient.flushMetadata).not.toHaveBeenCalled()
    })

    it('preserves cached health when re-linking the same PR', async () => {
        const existing = {
            kind: 'github_pr' as const,
            repo: 'tiann/hapi',
            number: 1163,
            url: 'https://github.com/tiann/hapi/pull/1163',
            role: 'primary' as const,
            source: 'agent' as const,
            linkedAt: 300,
            openState: 'open' as const,
            checks: 'pending' as const,
            merge: 'unstable' as const,
            statusCheckedAt: 200,
            estateCode: 'ci_pending'
        }
        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: true,
            status: 200,
            externalRefs: [existing]
        })
        const sessionClient = {
            sessionId: 'sess-1',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [existing] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const client = await connectWithClient(sessionClient)
        const result = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/1163' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(mockUpsertSessionExternalRef).toHaveBeenCalledOnce()
        expect(sessionClient.flushMetadata).not.toHaveBeenCalled()
    })

    it('errors when the hub does not persist the linked ref', async () => {
        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: true,
            status: 200,
            externalRefs: []
        })
        const sessionClient = {
            sessionId: 'sess-1',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const client = await connectWithClient(sessionClient)
        const result = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/1163' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('Hub did not persist the PR link')
    })

    it('fails once at MAX_EXTERNAL_REFS without queueing metadata retries', async () => {
        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: false,
            status: 400,
            error: 'at most 32 external refs are allowed'
        })
        const sessionClient = {
            sessionId: 'sess-1',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const client = await connectWithClient(sessionClient)
        const result = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/1163' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('at most 32 external refs')
        expect(mockUpsertSessionExternalRef).toHaveBeenCalledOnce()
        expect(sessionClient.flushMetadata).not.toHaveBeenCalled()
    })
})

describe('startHappyServer dynamic link_pr awareness', () => {
    let stopServer: (() => void) | null
    let mcp: Client | null

    afterEach(async () => {
        await mcp?.close()
        stopServer?.()
        mcp = null
        stopServer = null
        mockFetchGithubPrAwarenessEnabled.mockReset()
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        mockUpsertSessionExternalRef.mockReset()
    })

    function sessionClient(): ApiSessionClient {
        return {
            sessionId: 'sess-awareness',
            updateMetadata: vi.fn(),
            flushMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => ({ externalRefs: [] })),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
    }

    it('toggles link_pr list visibility without dropping the MCP session', async () => {
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        const server = await startHappyServer(sessionClient(), {
            enableChangeTitle: false,
            awarenessPollMs: 0,
        })
        stopServer = server.stop
        expect(server.toolNames).toContain('link_pr')

        mcp = new Client({ name: 'hapi-awareness-dynamic', version: '1.0.0' })
        await mcp.connect(mcpTransport(server))

        const offTools = await mcp.listTools()
        expect(offTools.tools.map((tool) => tool.name)).not.toContain('link_pr')

        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(true)
        // Any request re-syncs visibility; listTools is enough.
        const onTools = await mcp.listTools()
        expect(onTools.tools.map((tool) => tool.name)).toContain('link_pr')

        mockUpsertSessionExternalRef.mockResolvedValue({
            ok: true,
            status: 200,
            externalRefs: [{
                kind: 'github_pr',
                repo: 'tiann/hapi',
                number: 1163,
                url: 'https://github.com/tiann/hapi/pull/1163',
                role: 'primary',
                source: 'agent',
                linkedAt: 1
            }]
        })
        const linked = await mcp.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/1163' }
        }) as ToolResult
        expect(linked.isError).toBeFalsy()

        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        const offAgain = await mcp.listTools()
        expect(offAgain.tools.map((tool) => tool.name)).not.toContain('link_pr')

        // Unrelated tools remain available on the same connection.
        expect(offAgain.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
            'display_image',
            'display_video',
            'display_media',
            'list_peers',
            'ping_peer',
            'inspect_peer',
        ]))
    })

    it('does not emit tools/list_changed when awareness is unchanged', async () => {
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        const server = await startHappyServer(sessionClient(), {
            enableChangeTitle: false,
            awarenessPollMs: 0,
        })
        stopServer = server.stop

        mcp = new Client({ name: 'hapi-awareness-idempotent', version: '1.0.0' })
        await mcp.connect(mcpTransport(server))
        await mcp.listTools()

        let listChanged = 0
        mcp.setNotificationHandler(ToolListChangedNotificationSchema, () => {
            listChanged += 1
        })

        await mcp.listTools()
        await mcp.listTools()
        expect(listChanged).toBe(0)

        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(true)
        await mcp.listTools()
        expect(listChanged).toBe(1)

        await mcp.listTools()
        await mcp.listTools()
        expect(listChanged).toBe(1)
    })

    it('polls hub awareness so idle HTTP clients learn about flips', async () => {
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        const server = await startHappyServer(sessionClient(), {
            enableChangeTitle: false,
            awarenessPollMs: 40,
            // Prove the poll path alone updates registration (no per-request sync).
            syncLinkPrOnRequest: false,
        })
        stopServer = server.stop

        mcp = new Client({ name: 'hapi-awareness-poll', version: '1.0.0' })
        await mcp.connect(mcpTransport(server))
        const baseline = await mcp.listTools()
        expect(baseline.tools.map((tool) => tool.name)).not.toContain('link_pr')

        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(true)
        await vi.waitFor(async () => {
            const onTools = await mcp!.listTools()
            expect(onTools.tools.map((tool) => tool.name)).toContain('link_pr')
        }, { timeout: 2000, interval: 50 })

        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        await vi.waitFor(async () => {
            const offTools = await mcp!.listTools()
            expect(offTools.tools.map((tool) => tool.name)).not.toContain('link_pr')
        }, { timeout: 2000, interval: 50 })
    })
})

describe('startHappyServer change_title', () => {
    let stopServer: (() => void) | null
    let client: Client | null

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        client = null
        stopServer = null
        resetAgentTitlePolicyForTests()
    })

    async function connectChangeTitleServer(sessionClient: ApiSessionClient, options?: Parameters<typeof startHappyServer>[1]) {
        const server = await startHappyServer(sessionClient, options)
        stopServer = server.stop
        client = new Client(
            { name: 'hapi-change-title-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(mcpTransport(server))
        return client
    }

    it('renames via metadata.name so spawn --name sessions update visibly', async () => {
        const updateMetadata = vi.fn()
        const sendClaudeSessionMessage = vi.fn()
        const sessionClient = {
            updateMetadata,
            refreshMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => null),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage
        } as unknown as ApiSessionClient

        const mcp = await connectChangeTitleServer(sessionClient)
        updateMetadata.mockClear()
        sendClaudeSessionMessage.mockClear()

        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: '  Renamed triage peer  ' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Successfully changed chat title to: "Renamed triage peer"')
        expect(updateMetadata).toHaveBeenCalledTimes(1)
        const handler = updateMetadata.mock.calls[0]?.[0] as (metadata: {
            path: string
            host: string
            name?: string
            summary?: { text: string }
        }) => {
            path: string
            host: string
            name?: string
            summary?: { text: string }
        }
        expect(handler({
            path: '/tmp',
            host: 'localhost',
            name: 'issue-triage-#54',
            summary: { text: 'stale' }
        })).toEqual({
            path: '/tmp',
            host: 'localhost',
            name: 'Renamed triage peer',
            summary: { text: 'stale' }
        })
        expect(sendClaudeSessionMessage).not.toHaveBeenCalled()
    })

    it.each([false, true])('reports a user lock, including one acquired while the title write is pending (%s)', async (inFlight) => {
        let locked = !inFlight
        const updateMetadata = vi.fn()
        const sessionClient = {
            updateMetadata,
            refreshMetadata: vi.fn(async () => true),
            // Name stays "Pinned" so a mid-flush lock means the rename did not stick.
            getMetadata: () => ({ path: '/tmp', host: 'localhost', name: 'Pinned', titleLocked: locked }),
            flushMetadata: vi.fn(async () => { locked = true; return true }),
            sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient
        const onChangeTitle = vi.fn()
        const mcp = await connectChangeTitleServer(sessionClient, { onChangeTitle })
        updateMetadata.mockClear()
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Agent' } }) as ToolResult
        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('locked by the user')
        expect(updateMetadata).toHaveBeenCalledTimes(inFlight ? 1 : 0)
        expect(onChangeTitle).not.toHaveBeenCalled()
    })

    it('treats a name_once lock after the rename sticks as success, not a false failure', async () => {
        applyHubAgentTitlePolicy('name_once')
        let meta: { path: string; host: string; name?: string; titleLocked?: boolean; titleLockSource?: string } = {
            path: '/tmp', host: 'localhost', name: 'Spawn label'
        }
        const sessionClient = {
            updateMetadata: vi.fn((handler: (current: typeof meta) => typeof meta) => {
                meta = handler(meta)
            }),
            refreshMetadata: vi.fn(async () => true),
            getMetadata: () => meta,
            flushMetadata: vi.fn(async () => {
                meta = { ...meta, titleLocked: true, titleLockSource: 'name_once' }
                return true
            }),
            sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient
        const onChangeTitle = vi.fn()
        const mcp = await connectChangeTitleServer(sessionClient, { onChangeTitle })
        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: 'Content-based title' }
        }) as ToolResult
        expect(result.isError).toBe(false)
        expect(meta.name).toBe('Content-based title')
        expect(meta.titleLocked).toBe(true)
        expect(onChangeTitle).toHaveBeenCalledWith('Content-based title')
    })

    it('distinguishes name-once policy locks from user padlocks in the refusal text', async () => {
        applyHubAgentTitlePolicy('name_once')
        const sessionClient = {
            updateMetadata: vi.fn(),
            refreshMetadata: vi.fn(async () => true),
            getMetadata: () => ({
                path: '/tmp',
                host: 'localhost',
                name: 'Already named',
                titleLocked: true,
                titleLockSource: 'name_once'
            }),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient
        const mcp = await connectChangeTitleServer(sessionClient)
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Retry' } }) as ToolResult
        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('name-once')
        expect(result.content?.[0]?.text).not.toContain('locked by the user')
    })

    it('ignores a stale name_once stamp once the hub policy is allow_rename', async () => {
        applyHubAgentTitlePolicy('allow_rename')
        let meta: { path: string; host: string; name?: string; titleLocked?: boolean; titleLockSource?: string } = {
            path: '/tmp',
            host: 'localhost',
            name: 'Named under name_once',
            titleLocked: true,
            titleLockSource: 'name_once'
        }
        const sessionClient = {
            updateMetadata: vi.fn((handler: (current: typeof meta) => typeof meta) => {
                meta = handler(meta)
            }),
            refreshMetadata: vi.fn(async () => true),
            getMetadata: () => meta,
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient
        const mcp = await connectChangeTitleServer(sessionClient)
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Allowed again' } }) as ToolResult
        expect(result.isError).toBe(false)
        expect(meta.name).toBe('Allowed again')
    })

    it.each([1, 2])('does not acknowledge a rename when metadata flush %s fails', async (failedFlush) => {
        const onChangeTitle = vi.fn()
        let flushes = 0
        const sessionClient = {
            updateMetadata: vi.fn(),
            refreshMetadata: vi.fn(async () => true),
            getMetadata: () => null,
            flushMetadata: vi.fn(async () => {
                flushes++
                if (flushes === 2) expect(onChangeTitle).toHaveBeenCalledWith('Manual Title')
                return flushes !== failedFlush
            })
        } as unknown as ApiSessionClient
        const mcp = await connectChangeTitleServer(sessionClient, { onChangeTitle })
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Manual Title' } }) as ToolResult
        expect(result.isError).toBe(true)
        expect(flushes).toBe(failedFlush)
        expect(onChangeTitle).toHaveBeenCalledTimes(failedFlush === 1 ? 0 : 1)
    })

    it('reports a user lock acquired while flushing manual-title precedence', async () => {
        let locked = false
        let flushes = 0
        const onChangeTitle = vi.fn()
        const sessionClient = {
            updateMetadata: vi.fn(),
            refreshMetadata: vi.fn(async () => true),
            getMetadata: () => ({ path: '/tmp', host: 'localhost', titleLocked: locked }),
            flushMetadata: vi.fn(async () => { locked = ++flushes === 2; return true })
        } as unknown as ApiSessionClient
        const mcp = await connectChangeTitleServer(sessionClient, { onChangeTitle })
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Manual' } }) as ToolResult
        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('locked by the user')
        expect(onChangeTitle).toHaveBeenCalledTimes(1)
    })

    it('refreshes a stale cached lock before allowing an explicit rename', async () => {
        let locked = true
        const sessionClient = {
            updateMetadata: vi.fn(), refreshMetadata: vi.fn(async () => { locked = false; return true }),
            getMetadata: () => ({ path: '/tmp', host: 'localhost', titleLocked: locked }),
            flushMetadata: vi.fn(async () => true), sendAgentMessage: vi.fn()
        } as unknown as ApiSessionClient
        const mcp = await connectChangeTitleServer(sessionClient)
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Unlocked' } }) as ToolResult
        expect(result.isError).toBe(false)
        expect(sessionClient.refreshMetadata).toHaveBeenCalled()
    })

    it('fails without mutating when the Hub lock cannot be read', async () => {
        const updateMetadata = vi.fn()
        const sessionClient = { updateMetadata, refreshMetadata: vi.fn(async () => false), sendAgentMessage: vi.fn() } as unknown as ApiSessionClient
        const mcp = await connectChangeTitleServer(sessionClient)
        updateMetadata.mockClear()
        const result = await mcp.callTool({ name: 'change_title', arguments: { title: 'Unknown' } }) as ToolResult
        expect(result.isError).toBe(true)
        expect(updateMetadata).not.toHaveBeenCalled()
    })

    it('returns an error for blank titles instead of claiming success', async () => {
        const updateMetadata = vi.fn()
        const sessionClient = {
            updateMetadata,
            refreshMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => null),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const mcp = await connectChangeTitleServer(sessionClient)
        updateMetadata.mockClear()

        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: '   ' }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toContain('Failed to change chat title')
        expect(updateMetadata).not.toHaveBeenCalled()
    })

    it('does not write titles when emitTitleSummary is disabled (Codex child isolation)', async () => {
        const updateMetadata = vi.fn()
        const sendClaudeSessionMessage = vi.fn()
        const sessionClient = {
            updateMetadata,
            refreshMetadata: vi.fn(async () => true),
            getMetadata: vi.fn(() => null),
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage
        } as unknown as ApiSessionClient

        const mcp = await connectChangeTitleServer(sessionClient, { emitTitleSummary: false })
        updateMetadata.mockClear()
        sendClaudeSessionMessage.mockClear()

        const result = await mcp.callTool({
            name: 'change_title',
            arguments: { title: 'Child Title' }
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(updateMetadata).not.toHaveBeenCalled()
        expect(sendClaudeSessionMessage).not.toHaveBeenCalled()
    })
})
describe('toClaudeAllowedHapiMcpTools', () => {
    it('keeps local-path and peer tools registered but out of Claude --allowedTools', () => {
        expect(toClaudeAllowedHapiMcpTools([
            'change_title',
            'display_image',
            'display_video',
            'display_media',
            'list_peers',
            'search_peers',
            'ping_peer',
            'inspect_peer',
            'spawn_peer',
            'session_job',
            'session_waiting',
            'skill_lookup'
        ])).toEqual([
            'mcp__hapi__change_title',
            'mcp__hapi__display_image',
            'mcp__hapi__list_peers',
            'mcp__hapi__search_peers',
            'mcp__hapi__session_job',
            'mcp__hapi__session_waiting',
            'mcp__hapi__skill_lookup'
        ])
        expect(toClaudeAllowedHapiMcpTools(['display_video'])).not.toContain('mcp__hapi__display_video')
        expect(toClaudeAllowedHapiMcpTools(['display_media'])).not.toContain('mcp__hapi__display_media')
    })
})

describe('resolveMcpSpawnPeerCwd', () => {
    it('prefers launcher workingDirectory over skillLookup and session path', async () => {
        const { resolveMcpSpawnPeerCwd } = await import('./startHappyServer')
        expect(resolveMcpSpawnPeerCwd({
            workingDirectory: '/launcher/cwd',
            skillWorkingDirectory: '/skill/cwd',
            sessionPath: '/session/path',
        })).toBe('/launcher/cwd')
    })

    it('prefers skillLookup workingDirectory over session metadata path', async () => {
        const { resolveMcpSpawnPeerCwd } = await import('./startHappyServer')
        expect(resolveMcpSpawnPeerCwd({
            skillWorkingDirectory: '/skill/cwd',
            sessionPath: '/session/path',
        })).toBe('/skill/cwd')
    })

    it('falls back to session metadata.path when skillLookup is absent', async () => {
        const { resolveMcpSpawnPeerCwd } = await import('./startHappyServer')
        expect(resolveMcpSpawnPeerCwd({
            skillWorkingDirectory: undefined,
            sessionPath: '/session/path',
        })).toBe('/session/path')
        expect(resolveMcpSpawnPeerCwd({
            skillWorkingDirectory: '  ',
            sessionPath: '  /session/path  ',
        })).toBe('/session/path')
    })

    it('returns undefined when neither cwd source is available', async () => {
        const { resolveMcpSpawnPeerCwd } = await import('./startHappyServer')
        expect(resolveMcpSpawnPeerCwd({})).toBeUndefined()
    })
})

describe('startHappyServer peer tools kill switch', () => {
    const originalFlag = process.env.HAPI_DISABLE_PEER_TOOLS
    let client: Client | null
    let stopServer: (() => void) | null

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        if (originalFlag === undefined) {
            delete process.env.HAPI_DISABLE_PEER_TOOLS
        } else {
            process.env.HAPI_DISABLE_PEER_TOOLS = originalFlag
        }
    })

    async function startServer(options: Parameters<typeof startHappyServer>[1] = {}): Promise<{ url: string; toolNames: string[] }> {
        const sessionClient = {
            sessionId: 'peer-tools-session',
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, options)
        stopServer = server.stop
        client = new Client(
            { name: 'hapi-peer-tools-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(mcpTransport(server))
        return { url: server.url, toolNames: server.toolNames }
    }


    it('supports a peer-only explicit tool allowlist', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const { toolNames } = await startServer({
            enableChangeTitle: false,
            enabledTools: ['list_peers', 'search_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'],
        })
        expect(toolNames).toEqual(['list_peers', 'search_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'])
        const tools = await client!.listTools()
        expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['list_peers', 'search_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
    })

    it('does not let the allowlist bypass HAPI_DISABLE_PEER_TOOLS', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        await expect(startServer({
            enableChangeTitle: false,
            enabledTools: ['list_peers', 'search_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'],
        })).rejects.toThrow('startHappyServer requires at least one enabled tool')
    })
    it('registers peer tools by default', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const { toolNames } = await startServer()
        expect(toolNames).toEqual(expect.arrayContaining(['list_peers', 'search_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
        const tools = await client!.listTools()
        const names = tools.tools.map((tool) => tool.name)
        expect(names).toEqual(expect.arrayContaining(['list_peers', 'search_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
    })

    it('omits peer tools from registration and toolNames when HAPI_DISABLE_PEER_TOOLS is set', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(true)
        const { toolNames } = await startServer()
        // link_pr and session_job are own-session (not peer) - they stay available
        // when peer tools are off.
        expect(toolNames).toEqual([
            'change_title',
            'link_pr',
            'display_image',
            'display_video',
            'display_media',
            'session_job',
            'session_waiting',
        ])
        const tools = await client!.listTools()
        const names = tools.tools.map((tool) => tool.name)
        expect(names).not.toContain('list_peers')
        expect(names).not.toContain('search_peers')
        expect(names).not.toContain('ping_peer')
        expect(names).not.toContain('inspect_peer')
        expect(names).not.toContain('spawn_peer')
        expect(names).toEqual(expect.arrayContaining([
            'link_pr',
            'display_image',
            'display_video',
            'display_media',
            'session_job',
            'session_waiting',
        ]))
    })
})

describe('startHappyServer display_links', () => {
    const TEST_SESSION_ID = 'display-links-session'
    let client: Client | null
    let stopServer: (() => void) | null
    let sendAgentMessage: ReturnType<typeof vi.fn>
    let displayLinksToolName: string

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        client = null
        stopServer = null
    })

    async function connect(extra: {
        enableDisplayLinks?: boolean
        flavor?: string
    } = {}): Promise<Client> {
        sendAgentMessage = vi.fn()
        const { buildDisplayLinksToolName } = await import('@hapi/protocol')
        displayLinksToolName = buildDisplayLinksToolName(TEST_SESSION_ID)
        const sessionClient = {
            sessionId: TEST_SESSION_ID,
            getMetadata: () => ({ name: 'Links', path: '/tmp', flavor: extra.flavor ?? 'cursor' }),
            updateMetadata: vi.fn(),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableChangeTitle: false,
            enableLinkPr: false,
            enableDisplayLinks: extra.enableDisplayLinks,
            skillLookup: extra.flavor
                ? { workingDirectory: '/tmp', flavor: extra.flavor }
                : undefined,
        })
        stopServer = server.stop
        client = new Client(
            { name: 'hapi-display-links-test', version: '1.0.0' },
            { capabilities: {} }
        )
        await client.connect(mcpTransport(server))
        return client
    }

    it('does not expose display_links for non-cursor flavors', async () => {
        const mcp = await connect({ flavor: 'opencode' })
        const tools = await mcp.listTools()
        const names = tools.tools.map((tool) => tool.name)
        expect(names).not.toContain('display_links')
        expect(names.some((name) => name.endsWith('_display_links'))).toBe(false)
    })

    it('exposes a per-session display_links tool for cursor flavor', async () => {
        const mcp = await connect({ flavor: 'cursor' })
        const tools = await mcp.listTools()
        const names = tools.tools.map((tool) => tool.name)
        expect(names).toContain(displayLinksToolName)
        expect(names).not.toContain('display_links')
    })

    async function mcpAuthArgs(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const { DISPLAY_LINKS_MCP_AUTH_ARG, readDisplayLinksToken } = await import('./displayLinksAuth')
        const token = readDisplayLinksToken(TEST_SESSION_ID)
        expect(token).toBeTruthy()
        return { ...args, [DISPLAY_LINKS_MCP_AUTH_ARG]: token }
    }

    it('paints display_links via sendAgentMessage with concatenated href bytes', async () => {
        const mcp = await connect({ enableDisplayLinks: true })
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'

        const result = await mcp.callTool({
            name: displayLinksToolName,
            arguments: await mcpAuthArgs({ urls: [{ href, title: 'Issue 1516' }], sessionId: TEST_SESSION_ID })
        }) as ToolResult

        expect(result.isError).toBe(false)
        expect(result.content?.[0]?.text).toContain('Displayed 1 link')
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'display-links',
            urls: [{ href: 'https://github.com/tiann/hapi/issues/1516', title: 'Issue 1516' }],
        }))
        const payload = sendAgentMessage.mock.calls[0]?.[0] as { urls: Array<{ href: string }> }
        expect(payload.urls[0]?.href).toBe(href)
        expect(payload.urls[0]?.href).not.toContain('tian/hapi')
    })

    it('refuses display_links MCP calls without the session credential', async () => {
        const mcp = await connect({ enableDisplayLinks: true })
        const result = await mcp.callTool({
            name: displayLinksToolName,
            arguments: { urls: [{ href: 'https://example.com/x' }], sessionId: TEST_SESSION_ID }
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toMatch(/unauthorized/i)
        expect(sendAgentMessage).not.toHaveBeenCalled()
    })

    it('rejects MCP requests without the session credential before dispatch (#3091)', async () => {
        const { readDisplayLinksToken } = await import('./displayLinksAuth')
        const { mcpServerFilePath } = await import('./mcpServerCredential')
        const sessionClient = {
            sessionId: TEST_SESSION_ID,
            getMetadata: () => ({ name: 'Auth', path: '/tmp', flavor: 'claude' }),
            updateMetadata: vi.fn(),
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, { enableLinkPr: false })
        stopServer = server.stop
        const request = (headers: Record<string, string>, method = 'initialize') => fetch(server.url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                ...headers,
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method,
                params: method === 'initialize'
                    ? { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '0' } }
                    : {},
            }),
        })

        expect((await request({})).status).toBe(401)
        expect((await request({ Authorization: 'Bearer wrong' })).status).toBe(401)

        // The long-lived display-links token must not open the MCP tools.
        expect((await request({ Authorization: `Bearer ${readDisplayLinksToken(TEST_SESSION_ID)}` })).status).toBe(401)

        const serverFile = mcpServerFilePath(TEST_SESSION_ID)
        expect(JSON.parse(readFileSync(serverFile, 'utf8'))).toEqual({ url: server.url, token: server.token })
        if (process.platform === 'win32') {
            const { execFileSync } = await import('node:child_process')
            const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
                $ErrorActionPreference = 'Stop'
                $acl = [IO.File]::GetAccessControl($env:HAPI_TEST_FILE)
                $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
                $acl.AreAccessRulesProtected
                $rules.Count
                foreach ($rule in $rules) {
                    $rule.IdentityReference.Value -eq [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
                    $rule.AccessControlType.ToString()
                }
            `], { env: { ...process.env, HAPI_TEST_FILE: serverFile }, encoding: 'utf8' })
            expect(result.trim().split(/\r?\n/)).toEqual(['True', '1', 'True', 'Allow'])
        } else {
            expect(statSync(serverFile).mode & 0o777).toBe(0o600)
        }

        const Authorization = `Bearer ${server.token}`
        const accepted = await request({ Authorization })
        expect(accepted.status).toBe(200)

        // Knowing a live MCP session id is not enough either.
        const mcpSessionId = accepted.headers.get('mcp-session-id')!
        expect((await request({ 'mcp-session-id': mcpSessionId }, 'tools/list')).status).toBe(401)
        expect((await request({ 'mcp-session-id': mcpSessionId, Authorization }, 'tools/list')).status).toBe(200)
    })

    it('removes its credential file on stop, but not the one of a newer server', async () => {
        const session = {
            sessionId: TEST_SESSION_ID,
            getMetadata: () => null,
            updateMetadata: vi.fn(),
        } as unknown as ApiSessionClient
        const older = await startHappyServer(session, { enableLinkPr: false })
        const newer = await startHappyServer(session, { enableLinkPr: false })
        older.stop()
        expect(JSON.parse(readFileSync(newer.credentialFile, 'utf8')).url).toBe(newer.url)
        newer.stop()
        expect(existsSync(newer.credentialFile)).toBe(false)
    })

    it('closes the listener when no credential file can be written', async () => {
        const root = await mkdtemp(join(tmpdir(), 'hapi-no-credential-'))
        const file = join(root, 'not-a-directory')
        writeFileSync(file, '')
        const listeners = () => process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length
        const before = listeners()
        for (const name of ['HAPI_HOME', 'TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(name, file)
        try {
            await expect(startHappyServer({
                sessionId: TEST_SESSION_ID,
                updateMetadata: vi.fn(),
            } as unknown as ApiSessionClient, { enableLinkPr: false })).rejects.toThrow()
            await vi.waitFor(() => expect(listeners()).toBe(before))
        } finally {
            vi.unstubAllEnvs()
            await rm(root, { recursive: true, force: true })
        }
    })

    it('accepts the hapi-display-image.mjs shell fallback (#3091)', async () => {
        sendAgentMessage = vi.fn()
        const server = await startHappyServer({
            sessionId: TEST_SESSION_ID,
            getMetadata: () => ({ name: 'Media', path: '/tmp', flavor: 'claude' }),
            updateMetadata: vi.fn(),
            sendAgentMessage,
        } as unknown as ApiSessionClient, { enableLinkPr: false })
        stopServer = server.stop
        // Hub metadata can name a port that another process has since taken.
        const staleHits: string[] = []
        const stale = createServer((req, res) => {
            staleHits.push(req.url ?? '')
            res.statusCode = 500
            res.end()
        })
        await new Promise<void>((resolve) => stale.listen(0, '127.0.0.1', resolve))
        const staleUrl = `http://127.0.0.1:${(stale.address() as AddressInfo).port}/`
        const hub = createServer((req, res) => {
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify(req.url === '/api/auth'
                ? { token: 'jwt' }
                : { session: { id: TEST_SESSION_ID, metadata: { hapiMcpUrl: staleUrl } } }))
        })
        await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
        const root = await mkdtemp(join(tmpdir(), 'hapi-display-image-'))
        const file = join(root, 'pixel.png')
        writeFileSync(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'))
        // Bun's isolated linker installs the MCP SDK under cli/ only, so run a copy
        // of the script where that install resolves.
        const cliDir = join(import.meta.dirname, '../../..')
        const script = join(root, 'hapi-display-image.mjs')
        await copyFile(join(cliDir, '../scripts/tooling/hapi-display-image.mjs'), script)
        await symlink(join(cliDir, 'node_modules'), join(root, 'node_modules'), 'junction')
        try {
            const { stdout } = await promisify(execFile)('bun', [
                script, '--hapi-home', join(dirname(server.credentialFile), '../..'), file,
            ], {
                env: {
                    ...process.env,
                    HAPI_HOST: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`,
                    HAPI_HOME: join(root, 'not-the-home'),
                    HAPI_SESSION_ID: TEST_SESSION_ID,
                    CLI_API_TOKEN: 'test',
                },
            })
            expect(JSON.parse(stdout).isError).not.toBe(true)
            expect(sendAgentMessage).toHaveBeenCalledTimes(1)
            expect(staleHits).toEqual([])
        } finally {
            await new Promise((resolve) => hub.close(resolve))
            await new Promise((resolve) => stale.close(resolve))
            await rm(root, { recursive: true, force: true })
        }
    }, 20_000)

    it('answers GET /display-links health before MCP dispatch (no paint, session id)', async () => {
        const { DISPLAY_LINKS_LOCAL_PATH } = await import('@hapi/protocol')
        sendAgentMessage = vi.fn()
        const sessionClient = {
            sessionId: TEST_SESSION_ID,
            getMetadata: () => ({ name: 'Links', path: '/tmp', flavor: 'cursor' }),
            updateMetadata: vi.fn(),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn(),
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableChangeTitle: false,
            enableLinkPr: false,
            enableDisplayLinks: true,
        })
        stopServer = server.stop
        const res = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server.url), { method: 'GET' })
        expect(res.ok).toBe(true)
        expect(await res.json()).toEqual({ ok: true, sessionId: TEST_SESSION_ID })
        expect(sendAgentMessage).not.toHaveBeenCalled()
        const { DISPLAY_LINKS_TOKEN_HEADER, readDisplayLinksToken } = await import('./displayLinksAuth')
        const token = readDisplayLinksToken(TEST_SESSION_ID)
        expect(token).toBeTruthy()
        const accepted = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server.url), {
            method: 'GET',
            headers: { [DISPLAY_LINKS_TOKEN_HEADER]: token! },
        })
        expect(accepted.ok).toBe(true)
        expect(await accepted.json()).toEqual({
            ok: true,
            sessionId: TEST_SESSION_ID,
            credential: 'accepted',
        })
        const rejected = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server.url), {
            method: 'GET',
            headers: { [DISPLAY_LINKS_TOKEN_HEADER]: 'other-home-token' },
        })
        expect(rejected.status).toBe(401)
        expect(sendAgentMessage).not.toHaveBeenCalled()
    })

    it('paints via POST /display-links local handler even when MCP discovery is off', async () => {
        const { DISPLAY_LINKS_LOCAL_PATH } = await import('@hapi/protocol')
        sendAgentMessage = vi.fn()
        const sessionClient = {
            sessionId: TEST_SESSION_ID,
            getMetadata: () => ({ name: 'Links', path: '/tmp', flavor: 'opencode' }),
            updateMetadata: vi.fn(),
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableChangeTitle: false,
            enableLinkPr: false,
            enableDisplayLinks: false,
            skillLookup: { workingDirectory: '/tmp', flavor: 'opencode' },
        })
        stopServer = server.stop
        const { DISPLAY_LINKS_TOKEN_HEADER, readDisplayLinksToken } = await import('./displayLinksAuth')
        const token = readDisplayLinksToken(TEST_SESSION_ID)
        expect(token).toBeTruthy()
        const href = 'https://github.com/tia' + 'nn' + '/hapi/issues/1516'
        const unauthorized = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server.url), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                urls: [{ href, title: 'Issue 1516' }],
                sessionId: TEST_SESSION_ID,
            }),
        })
        expect(unauthorized.status).toBe(401)
        const res = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server.url), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                [DISPLAY_LINKS_TOKEN_HEADER]: token!,
            },
            body: JSON.stringify({
                urls: [{ href, title: 'Issue 1516' }],
                sessionId: TEST_SESSION_ID,
            }),
        })
        expect(res.ok).toBe(true)
        const body = await res.json() as { ok: boolean; urlCount: number }
        expect(body).toEqual(expect.objectContaining({ ok: true, urlCount: 1 }))
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'display-links',
            urls: [{ href: 'https://github.com/tiann/hapi/issues/1516', title: 'Issue 1516' }],
        }))
    })

    it('keeps HappyServer startup alive when display-links credential storage fails', async () => {
        const { DISPLAY_LINKS_LOCAL_PATH } = await import('@hapi/protocol')
        const previousHome = process.env.HAPI_HOME
        const root = await mkdtemp(join(tmpdir(), 'hapi-dl-cred-fail-'))
        try {
            // sessions as a file → ensureDisplayLinksToken cannot mkdir the session dir.
            writeFileSync(join(root, 'sessions'), 'not-a-directory')
            process.env.HAPI_HOME = root
            sendAgentMessage = vi.fn()
            const sessionClient = {
                sessionId: TEST_SESSION_ID,
                getMetadata: () => ({ name: 'Links', path: '/tmp', flavor: 'opencode' }),
                updateMetadata: vi.fn(),
                sendAgentMessage,
                sendClaudeSessionMessage: vi.fn(),
            } as unknown as ApiSessionClient
            const server = await startHappyServer(sessionClient, {
                enableChangeTitle: false,
                enableLinkPr: false,
                enableDisplayLinks: false,
                skillLookup: { workingDirectory: '/tmp', flavor: 'opencode' },
            })
            stopServer = server.stop
            const res = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server.url), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    urls: [{ href: 'https://example.com/x' }],
                    sessionId: TEST_SESSION_ID,
                }),
            })
            expect(res.status).toBe(400)
            const body = await res.json() as { ok: boolean; error: string }
            expect(body.ok).toBe(false)
            expect(body.error).toMatch(/credential unavailable/i)
            expect(sendAgentMessage).not.toHaveBeenCalled()
            // The bridge still gets a usable credential, outside HAPI_HOME.
            expect(server.credentialFile.startsWith(root)).toBe(false)
            expect(JSON.parse(readFileSync(server.credentialFile, 'utf8'))).toEqual({ url: server.url, token: server.token })
        } finally {
            if (previousHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = previousHome
            await rm(root, { recursive: true, force: true })
        }
    })

    it('starts a thin display-links loopback without MCP tools for local sessions', async () => {
        const { DISPLAY_LINKS_LOCAL_PATH } = await import('@hapi/protocol')
        const { DISPLAY_LINKS_TOKEN_HEADER, readDisplayLinksToken } = await import('./displayLinksAuth')
        sendAgentMessage = vi.fn()
        const updateMetadata = vi.fn((updater: (metadata: Record<string, unknown>) => Record<string, unknown>) => {
            updater({})
        })
        const sessionClient = {
            sessionId: TEST_SESSION_ID,
            getMetadata: () => ({ name: 'Local', path: '/tmp', flavor: 'cursor' }),
            updateMetadata,
            sendAgentMessage,
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startDisplayLinksLoopback(sessionClient)
        expect(server).not.toBeNull()
        stopServer = server!.stop
        expect(updateMetadata).toHaveBeenCalled()
        const health = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server!.url), { method: 'GET' })
        expect(health.ok).toBe(true)
        expect(await health.json()).toEqual({ ok: true, sessionId: TEST_SESSION_ID })
        expect(sendAgentMessage).not.toHaveBeenCalled()
        const token = readDisplayLinksToken(TEST_SESSION_ID)
        expect(token).toBeTruthy()
        const accepted = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server!.url), {
            method: 'GET',
            headers: { [DISPLAY_LINKS_TOKEN_HEADER]: token! },
        })
        expect(await accepted.json()).toEqual({
            ok: true,
            sessionId: TEST_SESSION_ID,
            credential: 'accepted',
        })
        const rejected = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server!.url), {
            method: 'GET',
            headers: { [DISPLAY_LINKS_TOKEN_HEADER]: 'other-home-token' },
        })
        expect(rejected.status).toBe(401)
        expect(sendAgentMessage).not.toHaveBeenCalled()
        const href = 'https://example.com/local'
        const res = await fetch(new URL(DISPLAY_LINKS_LOCAL_PATH, server!.url), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                [DISPLAY_LINKS_TOKEN_HEADER]: token!,
            },
            body: JSON.stringify({
                urls: [{ href }],
                sessionId: TEST_SESSION_ID,
            }),
        })
        expect(res.ok).toBe(true)
        expect(sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'display-links',
            urls: [{ href }],
        }))
        const mcpProbe = await fetch(server!.url, { method: 'POST' })
        expect(mcpProbe.status).toBe(404)
    })

    it('returns null when the display-links loopback cannot bind', async () => {
        const { Server } = await import('node:net')
        const listenSpy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
            this: { emit: (event: string, err: Error) => boolean },
        ) {
            queueMicrotask(() => this.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })))
            return this as never
        })
        try {
            sendAgentMessage = vi.fn()
            const updateMetadata = vi.fn()
            const sessionClient = {
                sessionId: TEST_SESSION_ID,
                getMetadata: () => ({ name: 'Local', path: '/tmp', flavor: 'cursor' }),
                updateMetadata,
                sendAgentMessage,
                sendClaudeSessionMessage: vi.fn(),
            } as unknown as ApiSessionClient
            await expect(startDisplayLinksLoopback(sessionClient)).resolves.toBeNull()
            expect(updateMetadata).not.toHaveBeenCalled()
        } finally {
            listenSpy.mockRestore()
        }
    })

    it('refuses display_links when sessionId does not match the bound MCP session', async () => {
        const mcp = await connect({ enableDisplayLinks: true })
        const result = await mcp.callTool({
            name: displayLinksToolName,
            arguments: await mcpAuthArgs({ urls: [{ href: 'https://example.com/x' }], sessionId: 'wrong-session-id' })
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toMatch(/wrong-session/)
        expect(sendAgentMessage).not.toHaveBeenCalled()
    })

    it('refuses display_links when sessionId is omitted', async () => {
        const mcp = await connect({ enableDisplayLinks: true })
        const result = await mcp.callTool({
            name: displayLinksToolName,
            arguments: await mcpAuthArgs({ urls: [{ href: 'https://example.com/x' }] })
        }) as ToolResult

        // Required in the MCP schema — SDK rejects before the handler runs.
        expect(result.isError).toBe(true)
        expect(result.content?.[0]?.text).toMatch(/Input validation|-32602|sessionId/i)
        expect(sendAgentMessage).not.toHaveBeenCalled()
    })

    it('rejects javascript hrefs without emitting an agent message', async () => {
        const mcp = await connect({ enableDisplayLinks: true })
        const result = await mcp.callTool({
            name: displayLinksToolName,
            arguments: await mcpAuthArgs({ urls: [{ href: 'javascript:alert(1)' }], sessionId: TEST_SESSION_ID })
        }) as ToolResult

        expect(result.isError).toBe(true)
        expect(sendAgentMessage).not.toHaveBeenCalled()
    })
})

describe('startHappyServer default tool budget', () => {
    let client: Client | null
    let stopServer: (() => void) | null

    afterEach(async () => {
        await client?.close()
        stopServer?.()
        client = null
        stopServer = null
    })

    /**
     * An MCP tool's schema and description are resident in every turn whether
     * used or not — unlike a skill, which costs nothing until retrieved. This
     * test pins the default (no `enabledTools` restriction, no GitHub PR linked,
     * fresh session) advertised set so a future addition — ours or anyone's —
     * bumps this deliberately, with a reviewable diff, instead of silently
     * growing what every caller pays for on every turn.
     *
     * Measured via the real MCP `listTools()` response, not a source-text
     * regex: multi-line description strings (most of these are multi-line)
     * don't survive a naive single-line pattern, which previously undercounted
     * this same total by roughly 10x.
     */
    it('does not silently grow the default advertised tool set or its description budget', async () => {
        const sessionClient = {
            sessionId: 'tool-budget-session',
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        // Earlier describe blocks in this file flip the module-level
        // fetchGithubPrAwarenessEnabled mock to true and don't all reset it —
        // pin it explicitly rather than depend on suite execution order.
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(false)
        // awarenessPollMs: 0 — no background poll race. With awareness false,
        // link_pr stays hidden, matching a fresh session with no linked
        // GitHub PR yet.
        const server = await startHappyServer(sessionClient, { awarenessPollMs: 0 })
        stopServer = server.stop
        client = new Client({ name: 'hapi-tool-budget-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(mcpTransport(server))

        const tools = await client.listTools()
        const names = tools.tools.map((tool) => tool.name).sort()
        expect(names).toEqual([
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
            'spawn_peer'
        ])

        const totalDescriptionChars = tools.tools.reduce(
            (sum, tool) => sum + (tool.description?.length ?? 0),
            0
        )
        // Measured 7924 at time of writing. Budget, not a floor: a materially
        // longer description or a genuine new default tool should raise this
        // number deliberately — bump the constant in the same commit, with a
        // comment saying why — rather than let it drift unnoticed.
        expect(totalDescriptionChars).toBeLessThanOrEqual(8200)
    })
})
