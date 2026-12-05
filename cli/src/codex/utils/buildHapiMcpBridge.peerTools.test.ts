import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiSessionClient } from '@/api/apiSession'
import { resetPeerToolsForTests } from '@/modules/common/peerTools'

vi.mock('@/api/upsertSessionExternalRef', () => ({ upsertSessionExternalRef: vi.fn() }))
vi.mock('@/api/fetchGithubPrAwarenessEnabled', () => ({ fetchGithubPrAwarenessEnabled: vi.fn(async () => false) }))
vi.mock('@/utils/spawnHappyCLI', () => ({
    getHappyCliCommand: vi.fn((args: string[]) => ({ command: 'hapi', args }))
}))

import { buildHapiMcpBridge } from './buildHapiMcpBridge'

const original = process.env.HAPI_DISABLE_PEER_TOOLS

afterEach(() => {
    if (original === undefined) delete process.env.HAPI_DISABLE_PEER_TOOLS
    else process.env.HAPI_DISABLE_PEER_TOOLS = original
    resetPeerToolsForTests()
})

function client(peerToolsDisabled?: boolean): ApiSessionClient {
    return {
        sessionId: 'hub-session-peer',
        peerToolsDisabled,
        isPending: () => false,
        updateMetadata: vi.fn(),
    } as unknown as ApiSessionClient
}

/** The bridge built over the real session MCP server: which tools the Codex side is told about. */
describe('buildHapiMcpBridge peer-tools', () => {
    it('passes a peer-free --tools list and no list_peers approval for a disabled session', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const bridge = await buildHapiMcpBridge(client(true), { skillLookup: { workingDirectory: '/repo', flavor: 'codex' } })
        try {
            const toolsArg = bridge.mcpServers.hapi.args[bridge.mcpServers.hapi.args.indexOf('--tools') + 1]
            expect(toolsArg.split(',')).not.toContain('list_peers')
            expect(toolsArg.split(',')).not.toContain('ping_peer')
            expect(toolsArg.split(',')).not.toContain('inspect_peer')
            expect(toolsArg.split(',')).not.toContain('spawn_peer')
            expect(bridge.mcpServers.hapi.tools).not.toHaveProperty('list_peers')
        } finally {
            bridge.server.stop()
        }
    })

    it('passes the full --tools list for an enabled session', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const bridge = await buildHapiMcpBridge(client(false), { skillLookup: { workingDirectory: '/repo', flavor: 'codex' } })
        try {
            const toolsArg = bridge.mcpServers.hapi.args[bridge.mcpServers.hapi.args.indexOf('--tools') + 1]
            expect(toolsArg.split(',')).toEqual(expect.arrayContaining(['list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer']))
            expect(bridge.mcpServers.hapi.tools).toHaveProperty('list_peers')
        } finally {
            bridge.server.stop()
        }
    })

    it('honours the hub preference for a client without a snapshot (older hub fallback)', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS
        const { applyHubPeerToolsDisabled } = await import('@/modules/common/peerTools')
        applyHubPeerToolsDisabled(true)
        const bridge = await buildHapiMcpBridge(client(undefined), { skillLookup: { workingDirectory: '/repo', flavor: 'codex' } })
        try {
            const toolsArg = bridge.mcpServers.hapi.args[bridge.mcpServers.hapi.args.indexOf('--tools') + 1]
            expect(toolsArg.split(',')).not.toContain('list_peers')
        } finally {
            bridge.server.stop()
        }
    })
})
