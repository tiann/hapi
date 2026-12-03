import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiSessionClient } from '@/api/apiSession'
import { HAPI_SESSION_ID_ENV } from '@/agent/hapiSessionEnv'

const harness = vi.hoisted(() => ({
    startOptions: null as unknown,
    cliArgs: [] as string[],
    materialize: vi.fn(async () => true)
}))

vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: vi.fn(async (_client: unknown, options: { skillLookup?: unknown; enabledTools?: string[] }) => {
        harness.startOptions = options
        const defaultTools = options.skillLookup
            ? ['change_title', 'link_pr', 'display_image', 'display_video', 'display_media', 'list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer', 'session_job', 'session_waiting', 'skill_lookup']
            : ['change_title', 'link_pr', 'display_image', 'display_video', 'display_media', 'list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer', 'session_job', 'session_waiting']
        const toolNames = options.enabledTools
            ? defaultTools.filter((name) => options.enabledTools!.includes(name))
            : defaultTools
        return {
            url: 'http://127.0.0.1:43006/',
            toolNames,
            stop: vi.fn()
        }
    })
}))

vi.mock('@/utils/spawnHappyCLI', () => ({
    getHappyCliCommand: vi.fn((args: string[]) => {
        harness.cliArgs = args
        return { command: 'hapi', args }
    })
}))

import { buildHapiMcpBridge } from './buildHapiMcpBridge'

function createClient(options?: { pending?: boolean; sessionId?: string }): ApiSessionClient {
    let pending = options?.pending ?? false
    return {
        sessionId: options?.sessionId ?? 'hub-session-1',
        isPending: () => pending,
        materialize: async () => {
            const ok = await harness.materialize()
            if (ok) {
                pending = false
            }
            return ok
        }
    } as unknown as ApiSessionClient
}

describe('buildHapiMcpBridge skill lookup config', () => {
    beforeEach(() => {
        harness.startOptions = null
        harness.cliArgs = []
        harness.materialize.mockReset()
        harness.materialize.mockResolvedValue(true)
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('forwards the enabled HTTP tool through STDIO and auto-approves it', async () => {
        const skillLookup = {
            workingDirectory: '/repo',
            flavor: 'opencode'
        }

        const bridge = await buildHapiMcpBridge(createClient(), { skillLookup })

        expect(harness.startOptions).toEqual({
            emitTitleSummary: undefined,
            enableChangeTitle: undefined,
            enableLinkPr: undefined,
            workingDirectory: '/repo',
            skillLookup
        })
        expect(harness.cliArgs).toEqual([
            'mcp',
            '--url',
            'http://127.0.0.1:43006/',
            '--tools',
            'change_title,link_pr,display_image,display_video,display_media,list_peers,ping_peer,inspect_peer,spawn_peer,session_job,session_waiting,skill_lookup',
            '--hapi-session-id',
            'hub-session-1',
        ])
        expect(bridge.mcpServers.hapi.tools).toEqual({
            link_pr: { approval_mode: 'prompt' },
            display_image: { approval_mode: 'prompt' },
            display_video: { approval_mode: 'prompt' },
            display_media: { approval_mode: 'prompt' },
            change_title: { approval_mode: 'approve' },
            list_peers: { approval_mode: 'approve' },
            session_job: { approval_mode: 'approve' },
            session_waiting: { approval_mode: 'approve' },
            skill_lookup: { approval_mode: 'approve' }
        })
    })

    it('prompts for link_pr so read-only mode still consults the permission handler', async () => {
        const bridge = await buildHapiMcpBridge(createClient())
        const tools = bridge.mcpServers.hapi.tools

        expect(tools).toMatchObject({
            link_pr: { approval_mode: 'prompt' },
            change_title: { approval_mode: 'approve' },
        })
    })

    it('does not expose skill_lookup for native-skill bridge callers', async () => {
        const bridge = await buildHapiMcpBridge(createClient())

        expect(harness.cliArgs).toEqual([
            'mcp',
            '--url',
            'http://127.0.0.1:43006/',
            '--tools',
            'change_title,link_pr,display_image,display_video,display_media,list_peers,ping_peer,inspect_peer,spawn_peer,session_job,session_waiting',
            '--hapi-session-id',
            'hub-session-1',
        ])
        expect(bridge.mcpServers.hapi.tools).toEqual({
            link_pr: { approval_mode: 'prompt' },
            display_image: { approval_mode: 'prompt' },
            display_video: { approval_mode: 'prompt' },
            display_media: { approval_mode: 'prompt' },
            change_title: { approval_mode: 'approve' },
            list_peers: { approval_mode: 'approve' },
            session_job: { approval_mode: 'approve' },
            session_waiting: { approval_mode: 'approve' }
        })
    })

    it('materializes pending lazy sessions before starting the MCP server', async () => {
        const client = createClient({ pending: true, sessionId: 'lazy-session-1' })

        await buildHapiMcpBridge(client)

        expect(harness.materialize).toHaveBeenCalledOnce()
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('lazy-session-1')
        expect(client.isPending()).toBe(false)
    })

    it('fails closed when pending materialization fails', async () => {
        harness.materialize.mockResolvedValue(false)
        const client = createClient({ pending: true, sessionId: 'lazy-session-fail' })

        await expect(buildHapiMcpBridge(client)).rejects.toThrow(
            'Failed to materialize HAPI session lazy-session-fail before MCP bridge start'
        )
        expect(process.env[HAPI_SESSION_ID_ENV]).toBeUndefined()
    })

    it('restricts registered server tools and bridge config when enabledTools is provided', async () => {
        const bridge = await buildHapiMcpBridge(createClient(), {
            workingDirectory: '/repo',
            skillLookup: { workingDirectory: '/repo', flavor: 'agy' },
            enabledTools: ['change_title', 'session_job', 'skill_lookup']
        })

        expect(harness.startOptions).toMatchObject({
            workingDirectory: '/repo',
            skillLookup: { workingDirectory: '/repo', flavor: 'agy' },
            enabledTools: ['change_title', 'session_job', 'skill_lookup']
        })
        const toolsFlagIdx = harness.cliArgs.indexOf('--tools')
        expect(harness.cliArgs[toolsFlagIdx + 1]).toBe('change_title,session_job,skill_lookup')
        expect(bridge.mcpServers.hapi.tools).toEqual({
            change_title: { approval_mode: 'approve' },
            session_job: { approval_mode: 'approve' },
            skill_lookup: { approval_mode: 'approve' }
        })
    })
})

describe('buildHapiMcpBridge bot peer tools', () => {
    beforeEach(() => {
        harness.startOptions = null
        harness.cliArgs = []
        harness.materialize.mockReset()
        harness.materialize.mockResolvedValue(true)
        delete process.env[HAPI_SESSION_ID_ENV]
    })

    it('auto-approves the peer MCP tools for a bot home chat', async () => {
        const bridge = await buildHapiMcpBridge({ ...createClient(), botId: 'bot-1', getMetadata: () => ({ name: 'Ops' }) } as unknown as ApiSessionClient)
        const tools = bridge.mcpServers.hapi.tools as Record<string, { approval_mode: string }>
        expect(tools).toMatchObject({
            list_peers: { approval_mode: 'approve' },
            ping_peer: { approval_mode: 'approve' },
            inspect_peer: { approval_mode: 'approve' },
            spawn_peer: { approval_mode: 'approve' },
            session_job: { approval_mode: 'approve' }
        })
    })

    it('keeps the peer tools prompting for an ordinary session', async () => {
        const bridge = await buildHapiMcpBridge(createClient())
        const tools = bridge.mcpServers.hapi.tools as Record<string, { approval_mode: string }>
        expect(tools.list_peers).toEqual({ approval_mode: 'approve' })
        expect(tools).not.toHaveProperty('ping_peer')
        expect(tools).not.toHaveProperty('inspect_peer')
        expect(tools).not.toHaveProperty('spawn_peer')
    })
})
