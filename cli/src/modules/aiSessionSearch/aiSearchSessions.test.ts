import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ApiSessionClient } from '@/api/apiSession'
import { startHappyServer } from '@/claude/utils/startHappyServer'
import { configuration } from '@/configuration'

vi.mock('@/api/auth', () => ({ getAuthToken: () => 'test-token' }))

describe('ai_search_sessions cancellation', () => {
    const originalApiUrl = configuration.apiUrl
    let hub: Server | null = null
    let mcp: Client | null = null
    let stop: (() => void) | null = null

    afterEach(async () => {
        await mcp?.close()
        stop?.()
        hub?.closeAllConnections()
        hub?.close()
        configuration._setApiUrl(originalApiUrl)
    })

    /** Starts a search whose hub hangs on `hangOn`, then cancels the tool call. */
    async function cancelWhile(hangOn: string): Promise<{ paths: string[]; hubSawDisconnect: Promise<void> }> {
        const paths: string[] = []
        let reached!: () => void
        let disconnected!: () => void
        const hubReached = new Promise<void>((resolve) => { reached = resolve })
        const hubSawDisconnect = new Promise<void>((resolve) => { disconnected = resolve })
        hub = createServer((req, res) => {
            paths.push(req.url!)
            if (req.url === hangOn) {
                res.on('close', disconnected)
                reached()
                return
            }
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ token: 'jwt' }))
        })
        await new Promise<void>((resolve) => hub!.listen(0, '127.0.0.1', resolve))
        configuration._setApiUrl(`http://127.0.0.1:${(hub.address() as AddressInfo).port}`)

        const server = await startHappyServer({
            sessionId: 'caller',
            updateMetadata: vi.fn()
        } as unknown as ApiSessionClient, { enableLinkPr: false })
        stop = server.stop
        mcp = new Client({ name: 'cancel-test', version: '1.0.0' })
        await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url)))

        const controller = new AbortController()
        const call = mcp.callTool(
            { name: 'ai_search_sessions', arguments: { query: 'race' } },
            undefined,
            { signal: controller.signal }
        )
        const rejected = expect(call).rejects.toThrow()
        await hubReached
        controller.abort('stop')
        await rejected
        return { paths, hubSawDisconnect }
    }

    it('drops the hub request, which is what stops the model call', async () => {
        const { hubSawDisconnect } = await cancelWhile('/api/sessions/ai-search')
        await hubSawDisconnect
    })

    it('never starts the search when canceled while authenticating', async () => {
        const { paths, hubSawDisconnect } = await cancelWhile('/api/auth')
        await hubSawDisconnect
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(paths).toEqual(['/api/auth'])
    })
})
