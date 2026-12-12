import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge'
import { upsertSessionExternalRef } from '@/api/upsertSessionExternalRef'
import { fetchGithubPrAwarenessEnabled } from '@/api/fetchGithubPrAwareness'
import * as peerMessages from '@/modules/pingPeer/pingPeer'
import * as peerSpawn from '@/modules/spawnPeer/spawnPeer'
import * as sessionJobs from '@/modules/sessionJob/sessionJob'
import * as generatedImages from '@/modules/common/generatedImages'
import {
    applyHubAgentTitlePolicy,
    resetAgentTitlePolicyForTests
} from '@/modules/common/agentTitlePolicy'
import { startHappyServer, toClaudeAllowedHapiMcpTools } from './startHappyServer'

vi.mock('@/api/upsertSessionExternalRef', () => ({
    upsertSessionExternalRef: vi.fn()
}))

vi.mock('@/api/fetchGithubPrAwareness', () => ({
    fetchGithubPrAwarenessEnabled: vi.fn(async () => false)
}))

const mockUpsertSessionExternalRef = vi.mocked(upsertSessionExternalRef)
const mockFetchGithubPrAwarenessEnabled = vi.mocked(fetchGithubPrAwarenessEnabled)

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
            sendClaudeSessionMessage: vi.fn()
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
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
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
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))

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
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))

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
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))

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
            expect(ping).toHaveBeenCalledWith({
                sessionIdPrefix: 'peer-id', message: 'hello', deliveryMode, wake: false,
                signal: expect.any(AbortSignal), onResumeRequested: expect.any(Function), onSubmission: expect.any(Function)
            })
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
                sessionIdPrefix: 'peer-id', message: 'take over the build', deliveryMode: undefined, wake: true,
                signal: expect.any(AbortSignal), onResumeRequested: expect.any(Function), onSubmission: expect.any(Function)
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
            expect(inspect).toHaveBeenCalledWith({ sessionIdPrefix: 'peer-id', messageLimit: 12, signal: expect.any(AbortSignal) })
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
            expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ includeInactive: false, signal: expect.any(AbortSignal) }))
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

        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
        const tools = await mcp.listTools()

        expect(server.toolNames).toEqual([
            'display_image',
            'display_video',
            'display_media',
            'list_peers',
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
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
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
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))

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
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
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
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))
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
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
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
        await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
        return { url: server.url, toolNames: server.toolNames }
    }


    it('supports a peer-only explicit tool allowlist', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const { toolNames } = await startServer({
            enableChangeTitle: false,
            enabledTools: ['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'],
        })
        expect(toolNames).toEqual(['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'])
        const tools = await client!.listTools()
        expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
    })

    it('does not let the allowlist bypass HAPI_DISABLE_PEER_TOOLS', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1'
        await expect(startServer({
            enableChangeTitle: false,
            enabledTools: ['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'],
        })).rejects.toThrow('startHappyServer requires at least one enabled tool')
    })
    it('registers peer tools by default', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const { toolNames } = await startServer()
        expect(toolNames).toEqual(expect.arrayContaining(['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
        const tools = await client!.listTools()
        const names = tools.tools.map((tool) => tool.name)
        expect(names).toEqual(expect.arrayContaining(['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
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

describe('startHappyServer server-side authorizeToolCall gate', () => {
    let client: Client | null = null
    let stopServer: (() => void) | null = null

    function authenticatedTransport(server: Awaited<ReturnType<typeof startHappyServer>>) {
        return new StreamableHTTPClientTransport(new URL(server.url), {
            requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } }
        })
    }

    afterEach(async () => {
        await client?.close()
        client = null
        stopServer?.()
        stopServer = null
        vi.restoreAllMocks()
    })

    it('authenticates each request before opening or reusing a gated bridge session', async () => {
        let metadata = {}
        const sessionClient = {
            sessionId: 'agy-test',
            isPending: () => false,
            updateMetadata: (update: (current: object) => object) => { metadata = update(metadata) }
        } as unknown as ApiSessionClient
        const authorizeToolCall = vi.fn(() => ({ approved: false as const, reason: 'Approval required' }))
        const openBridge = () => buildHapiMcpBridge(sessionClient, {
            exportSessionEnv: false, enabledTools: ['inspect_peer'], authorizeToolCall
        })
        const first = await openBridge()
        const previousToken = first.mcpServers.hapi.env?.HAPI_HTTP_MCP_TOKEN
        first.server.stop()
        const { server, mcpServers } = await openBridge()
        stopServer = server.stop
        const helper = mcpServers.hapi
        const token = helper.env?.HAPI_HTTP_MCP_TOKEN
        expect(metadata).toEqual({ hapiMcpUrl: server.url })
        expect(new URL(server.url).pathname + new URL(server.url).search).toBe('/')
        const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
        const init = {
            method: 'POST',
            body: JSON.stringify({
                jsonrpc: '2.0', id: 1, method: 'initialize',
                params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
            })
        }
        expect((await fetch(server.url, { ...init, headers })).status).toBe(401)
        expect(token).toBeTruthy()
        expect(previousToken).toBeTruthy()
        expect(token).not.toEqual(previousToken)
        expect(JSON.stringify([helper.command, helper.args, metadata])).not.toContain(token)
        const previous = await fetch(server.url, { ...init, headers: { ...headers, authorization: `Bearer ${previousToken}` } })
        expect(previous.status).toBe(401)
        const valid = await fetch(server.url, { ...init, headers: { ...headers, authorization: `Bearer ${token}` } })
        expect(valid.status).toBe(200)
        await valid.text()
        const sessionId = valid.headers.get('mcp-session-id')!
        expect(sessionId).toBeTruthy()
        for (const method of ['GET', 'POST', 'DELETE']) {
            const response = await fetch(server.url, { method, headers: { ...headers, 'mcp-session-id': sessionId } })
            expect(response.status).toBe(401)
        }
        expect(authorizeToolCall).not.toHaveBeenCalled()
        client = new Client({ name: 'test', version: '1' })
        await client.connect(new StdioClientTransport({
            command: helper.command, args: helper.args, env: helper.env
        }))
        const result = await client.callTool({ name: 'inspect_peer', arguments: { sessionIdPrefix: 'test' } })
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result.content)).toContain('Approval required')
        expect(authorizeToolCall).toHaveBeenCalledOnce()
    }, 15_000)

    it('blocks denied or throwing authorizations before tool execution and allows approved calls', async () => {
        const inspectSpy = vi.spyOn(peerMessages, 'inspectPeer').mockResolvedValue({
            session: {
                id: 'peer-1234',
                active: true,
                updatedAt: 1000,
                metadata: { name: 'Peer', flavor: 'codex', path: '/repo', host: 'host-a' }
            },
            messages: []
        } as unknown as Awaited<ReturnType<typeof peerMessages.inspectPeer>>)
        mockFetchGithubPrAwarenessEnabled.mockResolvedValue(true)
        mockUpsertSessionExternalRef.mockResolvedValue({ ok: true, status: 200, externalRefs: [] })

        const decisions = new Map<string, { approved: boolean; reason?: string } | Error>([
            ['inspect_peer', { approved: false, reason: 'User denied inspect_peer' }],
            ['link_pr', new Error('permission handler unavailable')]
        ])
        const sessionClient = {
            sessionId: 'agy-session-1',
            getMetadata: () => ({ name: 'Agy', path: '/repo', flavor: 'agy' }),
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const settled = vi.fn()
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: true,
            authorizeToolCall: async (toolName, _args, { onSettled }) => {
                onSettled?.(() => settled(toolName))
                const outcome = decisions.get(toolName)
                if (outcome instanceof Error) throw outcome
                return outcome ?? { approved: true }
            }
        })
        stopServer = server.stop

        client = new Client({ name: 'hapi-auth-gate-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))

        const denied = await client.callTool({
            name: 'inspect_peer',
            arguments: { sessionIdPrefix: 'peer-1234' }
        }) as ToolResult
        expect(denied.isError).toBe(true)
        expect(denied.content?.[0]?.text).toContain('User denied inspect_peer')
        expect(inspectSpy).not.toHaveBeenCalled()

        const failedClosed = await client.callTool({
            name: 'link_pr',
            arguments: { url: 'https://github.com/tiann/hapi/pull/2562' }
        }) as ToolResult
        expect(failedClosed.isError).toBe(true)
        expect(failedClosed.content?.[0]?.text).toContain('permission handler unavailable')
        expect(mockUpsertSessionExternalRef).not.toHaveBeenCalled()

        decisions.set('inspect_peer', { approved: true })
        const allowed = await client.callTool({
            name: 'inspect_peer',
            arguments: { sessionIdPrefix: 'peer-1234' }
        }) as ToolResult
        expect(allowed.isError).toBe(false)
        expect(inspectSpy).toHaveBeenCalledOnce()
        expect(settled.mock.calls).toEqual([['inspect_peer'], ['link_pr'], ['inspect_peer']])
    })

    it('discards an approval that outlives its request scope and settles the call once', async () => {
        const inspect = vi.spyOn(peerMessages, 'inspectPeer')
        const settled = vi.fn()
        const turn = new AbortController()
        let current = true
        const server = await startHappyServer({
            sessionId: 'agy-session', getMetadata: () => ({}), updateMetadata: vi.fn()
        } as unknown as ApiSessionClient, {
            enableLinkPr: false,
            captureToolCallScope: () => ({ signal: turn.signal, isCurrent: () => current }),
            authorizeToolCall: (_name, _args, { onSettled }) => {
                onSettled?.(settled)
                current = false
                return { approved: true }
            }
        })
        stopServer = server.stop
        client = new Client({ name: 'superseded-approval', version: '1.0.0' })
        await client.connect(authenticatedTransport(server))
        const result = await client.callTool({ name: 'inspect_peer', arguments: { sessionIdPrefix: 'peer-1234' } })
        expect(result.isError).toBe(true)
        expect(inspect).not.toHaveBeenCalled()
        expect(settled).toHaveBeenCalledOnce()
    })

    it('aborts the authorizer signal when the server stops while approval is pending', async () => {
        let observedSignal: AbortSignal | undefined
        let enteredAuth!: () => void
        const authEntered = new Promise<void>((resolve) => { enteredAuth = resolve })

        const sessionClient = {
            sessionId: 'agy-session-2',
            getMetadata: () => ({}),
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false,
            authorizeToolCall: (_toolName, _args, { signal }) => {
                observedSignal = signal
                enteredAuth()
                return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => resolve({ approved: false, reason: 'stopped' }), { once: true })
                })
            }
        })
        stopServer = server.stop

        client = new Client({ name: 'hapi-auth-stop-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))

        const pendingCall = client.callTool({
            name: 'inspect_peer',
            arguments: { sessionIdPrefix: 'peer-1234' }
        }).catch(() => undefined)

        await authEntered
        expect(observedSignal?.aborted).toBe(false)
        server.stop()
        stopServer = null
        expect(observedSignal?.aborted).toBe(true)
        await client.close()
        client = null
        await pendingCall
    })

    it('keeps cancellation connected to an approved spawn during preflight', async () => {
        let observedSignal: AbortSignal | undefined
        let entered!: () => void
        const enteredPreflight = new Promise<void>((resolve) => { entered = resolve })
        const spawn = vi.spyOn(peerSpawn, 'spawnPeer').mockImplementation(async (options) => {
            observedSignal = options.signal
            entered()
            await new Promise<void>((resolve) => options.signal?.addEventListener('abort', () => resolve(), { once: true }))
            throw new Error('cancelled before spawn')
        })
        const sessionClient = {
            sessionId: 'agy-session',
            getMetadata: () => ({ path: '/repo', name: 'Agy' }),
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false,
            authorizeToolCall: async () => ({ approved: true })
        })
        stopServer = server.stop
        client = new Client({ name: 'hapi-spawn-abort-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const call = client.callTool({ name: 'spawn_peer', arguments: { directory: '/repo', message: 'work' } }).catch(() => undefined)
        await enteredPreflight
        expect(spawn).toHaveBeenCalledOnce()
        expect(observedSignal?.aborted).toBe(false)
        server.stop()
        stopServer = null
        expect(observedSignal?.aborted).toBe(true)
        await client.close()
        client = null
        await call
        expect(sessionClient.sendAgentMessage).not.toHaveBeenCalled()
    })

    it.each([
        ['spawn', 'created', 'was not sent'],
        ['messages', 'accepted', 'hub accepted the first message'],
        ['messages', 'gateway timeout', 'acceptance is unknown'],
        ['messages', 'rejected', 'was not sent'],
        ['verification', 'accepted', 'hub accepted the first message'],
        ['verification', 'lost acknowledgement', 'acceptance is unknown'],
        ['spawn', 'lost response', 'may have been created'],
        ['spawn', 'missing ID', 'may have been created'],
        ['spawn', 'runner timeout', 'may have been created'],
        ['spawn', 'runner upgrade needed', 'No peer was created'],
        ['spawn', 'defaults unavailable', 'No peer was created'],
        ['spawn', 'refused', 'No peer was created']
    ] as const)('handles Stop during %s with a %s outcome', async (stage, outcome, expected) => {
        const childId = 'cccccccc-1111-1111-1111-111111111111'
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const post = vi.fn(async (url: string, body: { localId?: string; text?: string }) => {
            if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
            if (url.endsWith(`/${stage}`)) await gate
            if (url.endsWith('/spawn')) {
                if (outcome === 'lost response') throw new Error('connection reset')
                if (outcome === 'missing ID') return { status: 200, data: { type: 'success' } }
                if (outcome === 'runner timeout') return { status: 200, data: { type: 'error', message: 'Codex startup is still unconfirmed for PID 123' } }
                if (outcome === 'runner upgrade needed') return { status: 200, data: { type: 'error', code: 'runner_upgrade_required' } }
                if (outcome === 'defaults unavailable') return { status: 500, data: { code: 'hub_spawn_defaults_unavailable' } }
                if (outcome === 'refused') return { status: 200, data: { type: 'error', message: 'Refused', childStarted: false } }
                return { status: 200, data: { type: 'success', sessionId: childId } }
            }
            if (url.endsWith('/messages') && body.localId) {
                if (outcome === 'lost acknowledgement') throw new Error('lost acknowledgement')
                if (outcome === 'gateway timeout') return { status: 504, data: {} }
                if (outcome === 'rejected') return { status: 409, data: { error: 'inactive' } }
                return { status: 200, data: { ok: true } }
            }
            throw new Error(`unexpected POST ${url}`)
        })
        const get = vi.fn(async (url: string) => {
            if (url.endsWith('/messages')) {
                await gate
                if (outcome === 'lost acknowledgement') {
                    const text = post.mock.calls.find(([target]) => target.endsWith('/messages'))![1].text
                    return { status: 200, data: { messages: [{ content: { role: 'user', content: { text } } }] } }
                }
                return { status: 200, data: { messages: [] } }
            }
            return { status: 200, data: { session: { id: childId, active: true, metadata: {} } } }
        })
        const spawn = peerSpawn.spawnPeer
        vi.spyOn(peerSpawn, 'spawnPeer').mockImplementation((options) => spawn({
            ...options, machineId: 'remote', localMachineId: 'local', hubPeerSpawnDefaults: null,
            http: { post, get } as never, apiUrl: 'http://hub.test', accessToken: 'tok'
        }))
        const sendAgentMessage = vi.fn()
        const sessionClient = {
            sessionId: 'agy-session', getMetadata: () => ({ path: '/repo' }), updateMetadata: vi.fn(), sendAgentMessage
        } as unknown as ApiSessionClient
        const settled = vi.fn()
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false, authorizeToolCall: (_name, _args, context) => {
                context.onSettled?.(settled)
                return { approved: true }
            }
        })
        stopServer = server.stop
        client = new Client({ name: 'spawn-stop-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const call = client.callTool({ name: 'spawn_peer', arguments: { directory: '/repo', message: 'work' } }).catch(() => undefined)
        try {
            await vi.waitFor(() => expect(stage === 'verification'
                ? get.mock.calls.some(([url]) => url.endsWith('/messages'))
                : post.mock.calls.some(([url]) => url.endsWith(`/${stage}`))).toBe(true))
            server.stop()
            stopServer = null
            expect(settled).not.toHaveBeenCalled()
            expect(sendAgentMessage).toHaveBeenCalledOnce()
            const provisional = sendAgentMessage.mock.calls[0]![0]
            expect(provisional.source).toBe('hapi-peer-status')
            if (stage === 'spawn') {
                expect(provisional.message).toContain('may have been created')
            } else {
                expect(provisional.message).toContain(`](/sessions/${childId})`)
                expect(provisional.message).toContain(post.mock.calls.find(([url]) => url.endsWith('/messages'))![1].localId)
                expect(provisional.message).toContain(stage === 'verification' && outcome === 'accepted'
                    ? 'hub accepted' : 'acceptance is unknown')
            }
        } finally {
            release()
        }
        await client.close()
        client = null
        await call
        await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce())
        expect(post.mock.calls.filter(([url]) => url.endsWith('/spawn'))).toHaveLength(1)
        expect(post.mock.calls.filter(([url]) => url.endsWith('/messages'))).toHaveLength(stage === 'spawn' ? 0 : 1)
        const changed = stage === 'spawn' ? expected !== 'may have been created'
            : stage === 'messages' ? outcome !== 'gateway timeout' : outcome === 'lost acknowledgement'
        expect(sendAgentMessage).toHaveBeenCalledTimes(changed ? 2 : 1)
        const notice = sendAgentMessage.mock.calls.at(-1)![0]
        expect(notice).toMatchObject({ type: 'message', source: 'hapi-peer-status' })
        expect(notice.message).toContain(expected)
        if (stage !== 'spawn' || outcome === 'created') {
            expect(notice.message).toContain(`](/sessions/${childId})`)
            if (stage !== 'spawn' && outcome !== 'rejected') {
                const message = post.mock.calls.find(([url]) => url.endsWith('/messages'))![1]
                expect(notice.message).toContain(message.localId)
                expect(notice.message).not.toContain('was delivered')
                if (outcome === 'accepted' || outcome === 'lost acknowledgement') expect(notice.message).toContain('transcript')
            }
        } else {
            expect(notice.message).not.toContain('/sessions/')
            if (!changed) expect(notice.message).toContain('before retrying')
        }
    })

    it.each(['display_image', 'display_video', 'display_media'] as const)(
        'does not publish %s after cancellation during file reading', async (tool) => {
            let release!: () => void
            let entered!: () => void
            const gate = new Promise<void>((resolve) => { release = resolve })
            const reading = new Promise<void>((resolve) => { entered = resolve })
            vi.spyOn(generatedImages, 'readBoundedRegularFile').mockImplementation(async () => {
                entered()
                await gate
                return Buffer.from([1])
            })
            vi.spyOn(generatedImages, 'detectImageMimeType').mockReturnValue('image/png')
            vi.spyOn(generatedImages, 'detectVideoMimeType').mockReturnValue('video/mp4')
            vi.spyOn(generatedImages, 'detectDisplayMediaMimeType').mockReturnValue('image/png')
            const register = vi.spyOn(generatedImages, 'registerGeneratedImage')
            const sendAgentMessage = vi.fn()
            const sessionClient = {
                sessionId: 'agy-session', getMetadata: () => ({}), updateMetadata: vi.fn(),
                sendAgentMessage, sendClaudeSessionMessage: vi.fn()
            } as unknown as ApiSessionClient
            const server = await startHappyServer(sessionClient, {
                enableLinkPr: false, authorizeToolCall: async () => ({ approved: true })
            })
            stopServer = server.stop
            client = new Client({ name: 'media-abort-test', version: '1.0.0' }, { capabilities: {} })
            await client.connect(authenticatedTransport(server))
            const call = client.callTool({ name: tool, arguments: { path: '/image' } }).catch(() => undefined)
            await reading
            server.stop()
            stopServer = null
            release()
            await client.close()
            client = null
            await call
            expect(register).not.toHaveBeenCalled()
            expect(sendAgentMessage).not.toHaveBeenCalled()
        }
    )

    it.each([
        ['update', 'authentication'],
        ['clear', 'session lookup'],
        ['update', 'refresh'],
        ['clear', 'refresh']
    ] as const)('stops a session_job %s during %s before the next mutation', async (action, stage) => {
        const turn = new AbortController()
        const mutation = vi.fn(async () => ({ status: 401 }))
        const http = {
            post: vi.fn(async () => {
                if (stage === 'authentication' || (stage === 'refresh' && mutation.mock.calls.length)) turn.abort()
                return { status: 200, data: { token: 'test' } }
            }),
            get: vi.fn(async () => {
                if (stage === 'session lookup') turn.abort()
                return { status: 200, data: { sessions: [{ id: 'agy-job' }] } }
            }),
            patch: mutation,
            delete: mutation
        }
        const options = { http: http as never, accessToken: 'test', apiUrl: 'http://hub.test' }
        const { updateSessionJob, clearSessionJob } = sessionJobs
        vi.spyOn(sessionJobs, 'updateSessionJob').mockImplementation(args => updateSessionJob({ ...args, ...options }))
        vi.spyOn(sessionJobs, 'clearSessionJob').mockImplementation(args => clearSessionJob({ ...args, ...options }))
        const server = await startHappyServer({
            sessionId: 'agy-job', updateMetadata: vi.fn()
        } as unknown as ApiSessionClient, {
            enableLinkPr: false,
            authorizeToolCall: () => ({ approved: true }),
            captureToolCallScope: () => ({ signal: turn.signal })
        })
        stopServer = server.stop
        client = new Client({ name: 'job-stop', version: '1' })
        await client.connect(authenticatedTransport(server))
        const result = await client.callTool({ name: 'session_job', arguments: { action, jobKey: 'build' } })
        expect(turn.signal.aborted).toBe(true)
        expect(mutation).toHaveBeenCalledTimes(stage === 'refresh' ? 1 : 0)
        expect(result).toMatchObject({ isError: true, content: [{ text: 'Turn aborted' }] })
    })

    it('does not publish a PR link after cancellation during the awareness check', async () => {
        let authorized = false
        let entered!: () => void
        let release!: () => void
        const checking = new Promise<void>((resolve) => { entered = resolve })
        const gate = new Promise<void>((resolve) => { release = resolve })
        mockFetchGithubPrAwarenessEnabled.mockImplementation(async () => {
            if (authorized) {
                entered()
                await gate
            }
            return true
        })
        const sessionClient = {
            sessionId: 'agy-session', getMetadata: () => ({}), updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(), sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            awarenessPollMs: 0,
            authorizeToolCall: async () => { authorized = true; return { approved: true } }
        })
        stopServer = server.stop
        client = new Client({ name: 'pr-abort-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const call = client.callTool({ name: 'link_pr', arguments: { url: 'https://github.com/tiann/hapi/pull/2849' } }).catch(() => undefined)
        await checking
        server.stop()
        stopServer = null
        release()
        await client.close()
        client = null
        await call
        expect(mockUpsertSessionExternalRef).not.toHaveBeenCalled()
        expect(sessionClient.sendAgentMessage).not.toHaveBeenCalled()
        mockFetchGithubPrAwarenessEnabled.mockReset().mockResolvedValue(false)
    })

    it.each([
        ['Stop', 'confirmed'],
        ['disconnect', 'confirmed'],
        ['Stop', 'rejected'],
        ['Stop', 'lost response'],
        ['Stop', 'wrong role']
    ] as const)('reports a PR link interrupted by %s during the upsert with a %s outcome', async (action, outcome) => {
        const turn = new AbortController()
        const sendAgentMessage = vi.fn()
        const settled = vi.fn()
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        mockUpsertSessionExternalRef.mockReset().mockImplementationOnce(async (_sessionId, ref) => {
            await gate
            if (outcome === 'lost response') throw new Error('timeout')
            if (outcome === 'rejected') return { ok: false, status: 403 }
            if (outcome === 'wrong role') return { ok: true, status: 200, externalRefs: [{ ...ref, role: 'secondary' }] }
            return { ok: true, status: 200, externalRefs: [ref] }
        })
        const server = await startHappyServer({
            sessionId: 'agy-session', getMetadata: () => ({}), updateMetadata: vi.fn(), sendAgentMessage
        } as unknown as ApiSessionClient, {
            enableLinkPr: true,
            authorizeToolCall: (_tool, _args, { onSettled }) => {
                onSettled?.(settled)
                return { approved: true }
            },
            captureToolCallScope: () => ({ signal: turn.signal })
        })
        stopServer = server.stop
        client = new Client({ name: 'pr-upsert-test', version: '1.0.0' })
        await client.connect(authenticatedTransport(server))
        const url = 'https://github.com/tiann/hapi/pull/2849'
        const call = client.callTool({ name: 'link_pr', arguments: { url } }).catch(() => undefined)
        try {
            await vi.waitFor(() => expect(mockUpsertSessionExternalRef).toHaveBeenCalledOnce())
            expect(sendAgentMessage).not.toHaveBeenCalled()
            if (action === 'disconnect') await client.close()
            else turn.abort()
            await vi.waitFor(() => expect(sendAgentMessage).toHaveBeenCalledOnce())
            expect(sendAgentMessage.mock.calls[0]![0]).toMatchObject({
                type: 'message', source: 'hapi-peer-status', message: expect.stringContaining('unconfirmed')
            })
            expect(sendAgentMessage.mock.calls[0]![0].message).toContain(url)
        } finally {
            release()
        }
        const result = await call
        if (action === 'Stop') expect(result).toMatchObject({ isError: true, content: [{ text: 'Turn aborted' }] })
        await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce())
        expect(mockUpsertSessionExternalRef).toHaveBeenCalledOnce()
        expect(sendAgentMessage).toHaveBeenCalledTimes(outcome === 'confirmed' || outcome === 'rejected' ? 2 : 1)
        const notice = sendAgentMessage.mock.calls.at(-1)![0].message
        expect(notice).toContain(url)
        if (outcome === 'confirmed') expect(notice).toContain('confirmed the primary PR link')
        if (outcome === 'rejected') expect(notice).toContain('rejected')
    })

    it('does not rename after cancellation during metadata refresh', async () => {
        let entered!: () => void
        let release!: () => void
        const refreshing = new Promise<void>((resolve) => { entered = resolve })
        const gate = new Promise<void>((resolve) => { release = resolve })
        const updateMetadata = vi.fn()
        const sessionClient = {
            sessionId: 'agy-session', getMetadata: () => ({}), updateMetadata,
            refreshMetadata: async () => { entered(); await gate; return true },
            flushMetadata: vi.fn(async () => true),
            sendAgentMessage: vi.fn(), sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false, authorizeToolCall: async () => ({ approved: true })
        })
        stopServer = server.stop
        client = new Client({ name: 'title-abort-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const call = client.callTool({ name: 'change_title', arguments: { title: 'late rename' } }).catch(() => undefined)
        await refreshing
        server.stop()
        stopServer = null
        release()
        await client.close()
        client = null
        await call
        expect(updateMetadata.mock.calls.map(([update]) => (update as (meta: object) => { name?: string })({}).name)).not.toContain('late rename')
    })

    it.each([
        ['lost response', null, 'acceptance is unknown'],
        ['gateway timeout', { status: 504, data: 'Gateway Timeout' }, 'acceptance is unknown'],
        ['missing acknowledgement', { status: 200, data: {} }, 'acceptance is unknown'],
        ['accepted', { status: 200, data: { ok: true } }, 'hub accepted'],
        ['rejected request', { status: 400, data: { error: 'Invalid body' } }, 'hub rejected']
    ] as const)('reports a stopped queued ping according to its POST outcome: %s', async (_outcome, response, expected) => {
        const peerId = 'dddddddd-1111-1111-1111-111111111111'
        const turn = new AbortController()
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const post = vi.fn(async (url: string, body: { localId?: string }) => {
            if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
            if (url.endsWith('/messages') && body.localId) {
                await gate
                if (response) return response
                throw new Error('connection reset')
            }
            throw new Error(`unexpected POST ${url}`)
        })
        const get = async () => ({ status: 200, data: { session: { id: peerId, active: true, metadata: {} } } })
        const ping = peerMessages.pingPeer
        vi.spyOn(peerMessages, 'pingPeer').mockImplementation((options) => ping({
            ...options, sessionId: peerId, http: { post, get } as never, accessToken: 'tok', apiUrl: 'http://hub.test'
        }))
        const sendAgentMessage = vi.fn()
        const sessionClient = {
            sessionId: 'agy-session', getMetadata: () => ({ path: '/repo' }), updateMetadata: vi.fn(), sendAgentMessage
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false, authorizeToolCall: () => ({ approved: true }), captureToolCallScope: () => ({ signal: turn.signal })
        })
        stopServer = server.stop
        client = new Client({ name: 'ping-lost-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const call = client.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: peerId, message: 'work', deliveryMode: 'queue' } })
        try {
            await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2))
            turn.abort()
            expect(sendAgentMessage).toHaveBeenCalledOnce()
            const provisional = sendAgentMessage.mock.calls[0]![0]
            expect(provisional.message).toContain('acceptance is unknown')
            expect(provisional.message).toContain(post.mock.calls[1]![1].localId)
            expect(provisional.message).toContain(`](/sessions/${peerId})`)
        } finally {
            release()
        }
        expect(await call).toMatchObject({ isError: true, content: [{ text: 'Turn aborted' }] })
        const sends = post.mock.calls.filter(([url]) => url.endsWith('/messages'))
        expect(sends).toHaveLength(1)
        expect(sendAgentMessage).toHaveBeenCalledTimes(expected === 'acceptance is unknown' ? 1 : 2)
        const notice = sendAgentMessage.mock.calls.at(-1)![0]
        expect(notice).toMatchObject({ type: 'message', source: 'hapi-peer-status' })
        expect(notice.message).toContain(expected)
        expect(notice.message).toContain(sends[0]![1].localId)
        expect(notice.message).toContain(`](/sessions/${peerId})`)
    })

    it.each(['auto', 'steer', 'resume'] as const)('interrupts a stalled %s request without losing peer status', async (stage) => {
        const peerId = 'dddddddd-1111-1111-1111-111111111111'
        const turn = new AbortController()
        const session = {
            id: peerId, active: stage !== 'resume', thinking: true, metadata: { flavor: 'codex' },
            agentState: { steeringActive: true }
        }
        const get = vi.fn(async () => ({ status: 200, data: { session } }))
        let release!: () => void
        const post = vi.fn(async (url: string, body: { localId?: string }, config: { signal?: AbortSignal }) => {
            if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'jwt' } }
            if (url.endsWith('/messages') && body.localId) return { status: 200, data: { ok: true } }
            if (!url.endsWith(stage === 'resume' ? '/resume' : '/steer')) throw new Error(`unexpected POST ${url}`)
            return new Promise<never>((_resolve, reject) => {
                release = () => reject(new Error('request interrupted'))
                config.signal?.addEventListener('abort', release, { once: true })
            })
        })
        const ping = peerMessages.pingPeer
        vi.spyOn(peerMessages, 'pingPeer').mockImplementation((options) => ping({
            ...options, sessionId: peerId, http: { post, get } as never, accessToken: 'tok', apiUrl: 'http://hub.test'
        }))
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue()
        const sendAgentMessage = vi.fn()
        const sessionClient = {
            sessionId: 'agy-session', getMetadata: () => ({ path: '/repo' }), updateMetadata: vi.fn(), sendAgentMessage
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false, authorizeToolCall: () => ({ approved: true }), captureToolCallScope: () => ({ signal: turn.signal })
        })
        stopServer = server.stop
        client = new Client({ name: 'ping-stop-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const call = client.callTool({
            name: 'ping_peer',
            arguments: {
                sessionIdPrefix: peerId, message: 'work', replyVia: 'caller',
                deliveryMode: stage === 'resume' ? 'queue' : stage, wake: stage === 'resume'
            }
        })
        await vi.waitFor(() => expect(release).toBeDefined())
        turn.abort()
        try {
            await vi.waitFor(() => expect(sendAgentMessage).toHaveBeenCalledOnce(), { timeout: 500 })
        } finally {
            release()
        }
        expect(await call).toMatchObject({ isError: true, content: [{ text: 'Turn aborted' }] })
        expect(forward).not.toHaveBeenCalled()
        expect(post).toHaveBeenCalledTimes(stage === 'resume' ? 2 : 3)
        const notice = sendAgentMessage.mock.calls[0]![0]
        expect(notice).toMatchObject({ type: 'message', source: 'hapi-peer-status' })
        expect(notice.message).toContain(`](/sessions/${peerId})`)
        if (stage === 'resume') {
            expect(notice.message).toContain('may have resumed')
            expect(notice.message).toContain('No message was sent')
        } else {
            expect(notice.message).toContain('hub accepted')
            expect(notice.message).toContain(post.mock.calls[1]![1].localId)
            expect(notice.message).toContain('steer outcome is unknown')
        }
    })

    it.each(['ping_peer', 'spawn_peer'] as const)('does not start reply forwarding for cancelled %s', async (tool) => {
        let entered!: () => void
        let release!: () => void
        const pending = new Promise<void>((resolve) => { entered = resolve })
        const gate = new Promise<void>((resolve) => { release = resolve })
        const peerResult = { sessionId: 'peer-id', name: 'peer', localId: 'msg-id', flavor: 'codex' as const }
        if (tool === 'ping_peer') {
            vi.spyOn(peerMessages, 'pingPeer').mockImplementation(async () => {
                entered(); await gate
                return { ...peerResult, resumed: false, delivery: 'accepted' }
            })
        } else {
            vi.spyOn(peerSpawn, 'spawnPeer').mockImplementation(async () => {
                entered(); await gate
                return peerResult
            })
        }
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue()
        const sessionClient = {
            sessionId: 'agy-session', getMetadata: () => ({ path: '/repo' }), updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(), sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient
        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false, authorizeToolCall: async () => ({ approved: true })
        })
        stopServer = server.stop
        client = new Client({ name: 'reply-abort-test', version: '1.0.0' }, { capabilities: {} })
        await client.connect(authenticatedTransport(server))
        const args = tool === 'ping_peer'
            ? { sessionIdPrefix: 'peer', message: 'work', replyVia: 'caller' }
            : { directory: '/repo', message: 'work', replyVia: 'caller' }
        const call = client.callTool({ name: tool, arguments: args }).catch(() => undefined)
        await pending
        server.stop()
        stopServer = null
        release()
        await client.close()
        client = null
        await call
        expect(forward).not.toHaveBeenCalled()
        await vi.waitFor(() => expect(sessionClient.sendAgentMessage).toHaveBeenCalledOnce())
        expect(sessionClient.sendAgentMessage).toHaveBeenCalledWith({
            type: 'message', source: 'hapi-peer-status',
            message: expect.stringMatching(tool === 'spawn_peer'
                ? /\/sessions\/peer-id\).*msg-id.*transcript/
                : /accepted.*msg-id.*\/sessions\/peer-id\)/i)
        })
    })

    it('aborts pending approval and skips tool execution when the HTTP caller disconnects mid-approval', async () => {
        const inspectSpy = vi.spyOn(peerMessages, 'inspectPeer').mockResolvedValue({
            session: {
                id: 'peer-disconnect',
                active: true,
                updatedAt: 1000,
                metadata: { name: 'Peer', flavor: 'codex', path: '/repo', host: 'host-a' }
            },
            messages: []
        } as unknown as Awaited<ReturnType<typeof peerMessages.inspectPeer>>)

        let observedSignal: AbortSignal | undefined
        let enteredAuth!: () => void
        let resolveAuth!: (value: { approved: true }) => void
        const authEntered = new Promise<void>((resolve) => { enteredAuth = resolve })
        const authDeferred = new Promise<{ approved: true }>((resolve) => { resolveAuth = resolve })

        const sessionClient = {
            sessionId: 'agy-session-disconnect',
            getMetadata: () => ({}),
            updateMetadata: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendClaudeSessionMessage: vi.fn()
        } as unknown as ApiSessionClient

        const server = await startHappyServer(sessionClient, {
            enableLinkPr: false,
            authorizeToolCall: (_toolName, _args, { signal }) => {
                observedSignal = signal
                enteredAuth()
                return authDeferred
            }
        })
        stopServer = server.stop

        // Initialize an MCP HTTP session first so we can issue a raw POST tool call and abort its socket.
        const initRes = await fetch(server.url, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${server.authToken}`,
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream'
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2025-03-26',
                    capabilities: {},
                    clientInfo: { name: 'disconnect-test', version: '1.0.0' }
                }
            })
        })
        expect(initRes.status).toBe(200)
        const mcpSessionId = initRes.headers.get('mcp-session-id')
        expect(mcpSessionId).toBeTruthy()
        await initRes.text()

        const fetchAbort = new AbortController()
        const callPromise = fetch(server.url, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${server.authToken}`,
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                'mcp-session-id': mcpSessionId!
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                    name: 'inspect_peer',
                    arguments: { sessionIdPrefix: 'peer-disconnect' }
                }
            }),
            signal: fetchAbort.signal
        }).catch(() => undefined)

        await authEntered
        expect(observedSignal?.aborted).toBe(false)

        // Drop the HTTP connection while approval is still pending (no MCP notifications/cancelled).
        fetchAbort.abort()
        await callPromise
        await vi.waitFor(() => expect(observedSignal?.aborted).toBe(true))

        // Even if a stale approval resolves after disconnect, the tool handler must never run.
        resolveAuth({ approved: true })
        await new Promise((resolve) => setTimeout(resolve, 30))
        expect(inspectSpy).not.toHaveBeenCalled()
    })
})
