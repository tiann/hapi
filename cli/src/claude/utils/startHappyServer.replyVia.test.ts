import { afterEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { ApiSessionClient } from '@/api/apiSession'
import * as peerMessages from '@/modules/pingPeer/pingPeer'
import * as peerSpawn from '@/modules/spawnPeer/spawnPeer'
import * as receipts from '@/modules/pingPeer/sessionReceipt'
import { SessionReceiptError } from '@/modules/pingPeer/sessionReceipt'
import { startHappyServer } from './startHappyServer'

vi.mock('@/api/fetchGithubPrAwareness', () => ({
    fetchGithubPrAwarenessEnabled: vi.fn(async () => false)
}))

type ToolResult = {
    content?: Array<{ type: string; text?: string }>
    isError?: boolean
}

const CHILD = 'child-1111-1111-1111-111111111111'
const HOME = 'home-1111-1111-1111-111111111111'

function sessionClient(): ApiSessionClient {
    return {
        sessionId: HOME,
        peerToolsDisabled: false,
        getMetadata: () => ({ name: 'Home', path: '/home/me/project', flavor: 'claude' }),
        updateMetadata: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendClaudeSessionMessage: vi.fn(),
        trackPeerReplyWait: (wait: Promise<unknown>) => wait
    } as unknown as ApiSessionClient
}

async function connect() {
    const server = await startHappyServer(sessionClient(), {})
    const mcp = new Client({ name: 'hapi-reply-via-test', version: '1.0.0' }, { capabilities: {} })
    await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: `Bearer ${server.token}` } }
    }))
    return { mcp, server }
}

const textOf = (result: ToolResult) => result.content?.[0]?.text ?? ''

describe('startHappyServer peer tools: replyVia', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("replyVia 'hub' asks the hub for the reply instead of watching from this process, for any agent", async () => {
        vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({ sessionId: CHILD, name: 'Worker', resumed: false, localId: 'ping-peer-1', delivery: 'accepted', flavor: 'pi' })
        const register = vi.spyOn(receipts, 'registerSessionReceipt').mockResolvedValue({ id: 'r1' } as never)
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue(undefined)
        const { mcp, server } = await connect()
        try {
            const result = await mcp.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: CHILD, message: 'hello', replyVia: 'hub' } }) as ToolResult
            expect(register).toHaveBeenCalledWith(CHILD, { parentSessionId: HOME, taskLocalId: 'ping-peer-1' })
            expect(forward).not.toHaveBeenCalled()
            expect(result.isError).toBe(false)
            expect(textOf(result)).toMatch(/^Accepted for child-1111-1111-1111-111111111111 \(Worker\) localId=ping-peer-1 .*; the hub will post its reply here when its turn ends$/)
        } finally {
            await mcp.close()
            server.stop()
        }
    })

    it('replyVia beats waitForReply', async () => {
        vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({ sessionId: CHILD, name: 'Worker', resumed: false, localId: 'ping-peer-1', delivery: 'accepted', flavor: 'codex' })
        const register = vi.spyOn(receipts, 'registerSessionReceipt').mockResolvedValue({ id: 'r1' } as never)
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue(undefined)
        const { mcp, server } = await connect()
        try {
            await mcp.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: CHILD, message: 'hello', waitForReply: true, replyVia: 'hub' } })
            expect(register).toHaveBeenCalledTimes(1)
            expect(forward).not.toHaveBeenCalled()

            vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({ sessionId: CHILD, name: 'Worker', resumed: false, localId: 'ping-peer-2', delivery: 'accepted', flavor: 'codex' })
            const result = await mcp.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: CHILD, message: 'again', waitForReply: false, replyVia: 'caller' } }) as ToolResult
            expect(register).toHaveBeenCalledTimes(1)
            expect(forward).toHaveBeenCalledWith({ peerSessionId: CHILD, taskLocalId: 'ping-peer-2', callerSessionId: HOME })
            expect(textOf(result)).toMatch(/; its reply will be posted here$/)
        } finally {
            await mcp.close()
            server.stop()
        }
    })

    it('falls back to the watch from this process when the hub will not take the receipt', async () => {
        vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({ sessionId: CHILD, name: 'Worker', resumed: false, localId: 'ping-peer-1', delivery: 'accepted', flavor: 'codex' })
        vi.spyOn(receipts, 'registerSessionReceipt').mockRejectedValue(new SessionReceiptError('rejected', 'register reply receipt failed: HTTP 404', 404))
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue(undefined)
        const { mcp, server } = await connect()
        try {
            const result = await mcp.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: CHILD, message: 'a', replyVia: 'hub' } }) as ToolResult
            expect(forward).toHaveBeenCalledWith({ peerSessionId: CHILD, taskLocalId: 'ping-peer-1', callerSessionId: HOME })
            expect(textOf(result)).toContain("; the hub would not take the receipt (register reply receipt failed: HTTP 404) — this session's hapi process watches instead: its reply will be posted here")
        } finally {
            await mcp.close()
            server.stop()
        }
    })

    it('an outcome the hub left unknown is asked once more, and never doubled by a watch from here', async () => {
        vi.spyOn(peerMessages, 'pingPeer').mockResolvedValue({ sessionId: CHILD, name: 'Worker', resumed: false, localId: 'ping-peer-1', delivery: 'accepted', flavor: 'codex' })
        const register = vi.spyOn(receipts, 'registerSessionReceipt')
            .mockRejectedValueOnce(new SessionReceiptError('failed', 'register reply receipt failed: timeout of 15000ms exceeded'))
            .mockRejectedValueOnce(new SessionReceiptError('failed', 'register reply receipt failed: HTTP 503', 503))
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply').mockResolvedValue(undefined)
        const { mcp, server } = await connect()
        try {
            const result = await mcp.callTool({ name: 'ping_peer', arguments: { sessionIdPrefix: CHILD, message: 'a', replyVia: 'hub' } }) as ToolResult
            expect(register).toHaveBeenCalledTimes(2)
            expect(forward).not.toHaveBeenCalled()
            expect(textOf(result)).toContain('; whether the hub will post its reply is unknown (register reply receipt failed: HTTP 503), so check the peer with inspect_peer')
        } finally {
            await mcp.close()
            server.stop()
        }
    })

    it('without replyVia or waitForReply nothing is asked of the hub and nobody watches', async () => {
        vi.spyOn(peerSpawn, 'spawnPeer').mockResolvedValue({ sessionId: CHILD, name: 'Worker', flavor: 'codex' })
        const register = vi.spyOn(receipts, 'registerSessionReceipt')
        const forward = vi.spyOn(peerMessages, 'forwardPeerReply')
        const { mcp, server } = await connect()
        try {
            const result = await mcp.callTool({ name: 'spawn_peer', arguments: { directory: '/srv/project', message: 'Run the tests' } }) as ToolResult
            expect(register).not.toHaveBeenCalled()
            expect(forward).not.toHaveBeenCalled()
            expect(textOf(result)).toBe('Spawned child-1111-1111-1111-111111111111 (Worker)')
        } finally {
            await mcp.close()
            server.stop()
        }
    })
})
