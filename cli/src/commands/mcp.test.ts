import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { describe, expect, it } from 'vitest'

describe('hapi mcp', () => {
    it('forwards tool calls, then exits on stdin EOF while its HTTP event stream is open', async () => {
        const upstream = new McpServer({ name: 'upstream', version: '1.0.0' })
        upstream.registerTool('change_title', {}, async () => ({
            content: [{ type: 'text', text: 'forwarded' }],
        }))
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
        await upstream.connect(transport)

        const eventStream = Promise.withResolvers<void>()
        const http = createServer((req, res) => {
            void transport.handleRequest(req, res)
            if (req.method === 'GET') eventStream.resolve()
        })
        http.listen(0, '127.0.0.1')
        await once(http, 'listening')
        const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/`

        const bridge = spawn(
            'bun',
            [join(import.meta.dirname, '..', 'index.ts'), 'mcp', '--url', url, '--tools', 'change_title'],
            { stdio: ['pipe', 'pipe', 'inherit'] },
        )
        try {
            const exited = once(bridge, 'exit')
            const replies = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]()
            const send = (message: object) => bridge.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)

            send({
                id: 1,
                method: 'initialize',
                params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
            })
            await replies.next()
            send({ method: 'notifications/initialized' })
            send({ id: 2, method: 'tools/call', params: { name: 'change_title', arguments: { title: 'Title' } } })
            const reply = await replies.next()
            expect(JSON.parse(reply.value ?? '').result.content[0].text).toBe('forwarded')
            await eventStream.promise

            bridge.stdin.end()

            // An MCP client may wait this long before it kills the server process.
            const timeout = new Promise((resolve) => setTimeout(resolve, 2_000, 'still running'))
            expect(await Promise.race([exited, timeout])).toEqual([0, null])
        } finally {
            bridge.kill('SIGKILL')
            await upstream.close()
            http.closeAllConnections()
            http.close()
        }
    }, 20_000)
})
