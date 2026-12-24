/**
 * Standalone helper must not send the display-links credential through HTTP_PROXY.
 * Bun: `proxy: false` forces a direct connection for that POST.
 */
import { createServer } from 'node:http'
import { describe, expect, it } from 'bun:test'

describe('hapi-display-links loopback paint vs HTTP_PROXY', () => {
    it('proxy:false reaches loopback even when HTTP_PROXY is set', async () => {
        let paintHits = 0
        let proxyHits = 0

        const paint = createServer((req, res) => {
            paintHits += 1
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
        })
        await new Promise((resolve) => paint.listen(0, '127.0.0.1', resolve))
        const paintPort = paint.address().port

        const proxy = createServer((req, res) => {
            proxyHits += 1
            res.writeHead(502)
            res.end('should not proxy loopback paint')
        })
        await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
        const proxyPort = proxy.address().port

        const previous = {
            HTTP_PROXY: process.env.HTTP_PROXY,
            http_proxy: process.env.http_proxy,
            HTTPS_PROXY: process.env.HTTPS_PROXY,
            https_proxy: process.env.https_proxy,
        }
        process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`
        process.env.http_proxy = process.env.HTTP_PROXY
        process.env.HTTPS_PROXY = process.env.HTTP_PROXY
        process.env.https_proxy = process.env.HTTP_PROXY

        try {
            const proxied = await fetch(`http://127.0.0.1:${paintPort}/display-links`, {
                method: 'POST',
                body: '{}',
            }).catch((error) => error)
            // Without proxy:false Bun may route via HTTP_PROXY (502 / connection weirdness).
            void proxied

            const direct = await fetch(`http://127.0.0.1:${paintPort}/display-links`, {
                method: 'POST',
                proxy: false,
                body: '{}',
            })
            expect(direct.ok).toBe(true)
            expect(paintHits).toBeGreaterThanOrEqual(1)
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
            await new Promise((resolve) => paint.close(resolve))
            await new Promise((resolve) => proxy.close(resolve))
        }
    })
})
