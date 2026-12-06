import { describe, expect, it } from 'bun:test'
import { resetConfigurationForTests, createConfiguration } from '../configuration'
import { Store } from '../store'
import { createSocketServer, SOCKET_PING_INTERVAL_MS, SOCKET_PING_TIMEOUT_MS } from './server'
import { MAX_GENERATED_IMAGE_BYTES, SOCKET_MAX_HTTP_BUFFER_SIZE } from './socketLimits'

describe('socket limits', () => {
    it('buffer size can carry the largest generated image after base64 + JSON-RPC framing', () => {
        // Generated images cross the /cli socket as a base64 string inside a JSON-RPC envelope.
        // base64 inflates the payload by ~4/3; the engine default (1e6) silently drops anything
        // above ~750 KB raw (issue #927). The buffer must exceed the largest allowed image.
        const base64Bytes = Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4
        expect(SOCKET_MAX_HTTP_BUFFER_SIZE).toBeGreaterThan(base64Bytes)
        // and must be well above the 1 MB engine default that caused the regression
        expect(SOCKET_MAX_HTTP_BUFFER_SIZE).toBeGreaterThan(1e6)
    })

    it('configures Engine.IO pingInterval=15s and pingTimeout=10s to align with 45s/60s offline thresholds', async () => {
        expect(SOCKET_PING_INTERVAL_MS).toBe(15_000)
        expect(SOCKET_PING_TIMEOUT_MS).toBe(10_000)
        await createConfiguration()
        const store = new Store(':memory:')
        const { io, engine } = createSocketServer({
            store,
            jwtSecret: new Uint8Array(32)
        })
        try {
            const ioOpts = (io as unknown as { opts?: { pingInterval?: number; pingTimeout?: number } }).opts
            expect(ioOpts?.pingInterval).toBe(15_000)
            expect(ioOpts?.pingTimeout).toBe(10_000)
            const engineOpts = (engine as unknown as { opts?: { pingInterval?: number; pingTimeout?: number } }).opts
            expect(engineOpts?.pingInterval).toBe(15_000)
            expect(engineOpts?.pingTimeout).toBe(10_000)
        } finally {
            io.close()
            store.close()
            resetConfigurationForTests()
        }
    })
})
