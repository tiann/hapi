import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiSessionClient } from '@/api/apiSession'
import {
    HAPI_CURSOR_ORIGIN_SESSION_ID_ENV,
    HAPI_SESSION_ID_ENV,
    exportCursorOriginSessionEnv,
} from '@/agent/hapiSessionEnv'

const harness = vi.hoisted(() => ({
    startOptions: null as unknown,
    cliArgs: [] as string[],
    materialize: vi.fn(async () => true)
}))

vi.mock('@/claude/utils/startHappyServer', () => ({
    startHappyServer: vi.fn(async (_client: unknown, options: {
        skillLookup?: { flavor?: string }
        enableDisplayLinks?: boolean
        enabledTools?: string[]
    }) => {
        harness.startOptions = options
        const cursorLinks = options.enableDisplayLinks === true
            || (options.enableDisplayLinks !== false && options.skillLookup?.flavor === 'cursor')
        const defaultTools = [
            'change_title',
            'link_pr',
            'display_image',
            'display_video',
            'display_media',
            ...(cursorLinks ? [`hapi_hub_session_1_display_links`] as const : []),
            'list_peers',
            'search_peers',
            'ping_peer',
            'inspect_peer',
            'spawn_peer',
            'session_job',
            'session_waiting',
            ...(options.skillLookup ? ['skill_lookup'] as const : []),
        ]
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

import { mcpServerFilePath } from '@/claude/utils/mcpServerCredential'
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
        delete process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]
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
            enableDisplayLinks: undefined,
            workingDirectory: '/repo',
            skillLookup
        })
        expect(harness.cliArgs).toEqual([
            'mcp',
            '--url',
            'http://127.0.0.1:43006/',
            '--credential-file',
            mcpServerFilePath('hub-session-1'),
            '--tools',
            'change_title,link_pr,display_image,display_video,display_media,list_peers,search_peers,ping_peer,inspect_peer,spawn_peer,session_job,session_waiting,skill_lookup',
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
            search_peers: { approval_mode: 'approve' },
            session_job: { approval_mode: 'approve' },
            session_waiting: { approval_mode: 'approve' },
            skill_lookup: { approval_mode: 'approve' }
        })
        expect(bridge.mcpServers.hapi.tools).not.toHaveProperty('display_links')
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
            '--credential-file',
            mcpServerFilePath('hub-session-1'),
            '--tools',
            'change_title,link_pr,display_image,display_video,display_media,list_peers,search_peers,ping_peer,inspect_peer,spawn_peer,session_job,session_waiting',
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
            search_peers: { approval_mode: 'approve' },
            session_job: { approval_mode: 'approve' },
            session_waiting: { approval_mode: 'approve' }
        })
        expect(bridge.mcpServers.hapi.tools).not.toHaveProperty('display_links')
    })

    it('auto-approves per-session display_links for cursor sessions', async () => {
        const bridge = await buildHapiMcpBridge(createClient({ sessionId: 'hub-session-1' }), {
            enableDisplayLinks: true,
            skillLookup: { workingDirectory: '/repo', flavor: 'cursor' }
        })
        const toolName = 'hapi_hub_session_1_display_links'
        expect(harness.cliArgs.at(-3)).toContain(toolName)
        expect(bridge.mcpServers.hapi.tools?.[toolName]).toEqual({ approval_mode: 'approve' })
        expect(bridge.mcpServers.hapi.tools).not.toHaveProperty('display_links')
    })

    it('keeps a Cursor origin stamp after the real bootstrap/bridge export path (launcher ordering)', async () => {
        // Decisive regression for tip 1e8ae668c: stamp then buildHapiMcpBridge must
        // leave ORIGIN set for MCP children under both exportSessionEnv values.
        const chatId = 'cursor-chat-owning-row'
        exportCursorOriginSessionEnv(chatId)
        await buildHapiMcpBridge(createClient({ sessionId: chatId }), {
            enableDisplayLinks: true,
            exportSessionEnv: false,
            skillLookup: { workingDirectory: '/repo', flavor: 'cursor' },
        })
        expect(process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]).toBe(chatId)

        exportCursorOriginSessionEnv(chatId)
        await buildHapiMcpBridge(createClient({ sessionId: 'worker-or-same-row' }), {
            enableDisplayLinks: true,
            skillLookup: { workingDirectory: '/repo', flavor: 'cursor' },
        })
        expect(process.env[HAPI_CURSOR_ORIGIN_SESSION_ID_ENV]).toBe(chatId)
        expect(process.env[HAPI_SESSION_ID_ENV]).toBe('worker-or-same-row')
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
