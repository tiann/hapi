import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GeneratedImageResponse } from '@hapi/protocol/apiTypes'
import { Store } from '../store'
import { RpcRegistry, rpcKey } from '../socket/rpcRegistry'
import { GeneratedMediaCache } from './generatedMediaCache'
import { SyncEngine, type SyncEvent } from './syncEngine'

const MISSING: GeneratedImageResponse = { success: false, error: 'Generated image not found' }

function media(bytes: string): GeneratedImageResponse {
    return { success: true, content: Buffer.from(bytes).toString('base64'), mimeType: 'image/png', fileName: '圖.png' }
}

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'hapi-media-cache-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('GeneratedMediaCache', () => {
    it('serves the stored copy once the source is gone, within one namespace only', async () => {
        await new GeneratedMediaCache(dir).load('a', 'img', async () => media('line\nbreak'))

        const afterRestart = new GeneratedMediaCache(dir)
        expect(await afterRestart.load('a', 'img', async () => MISSING)).toEqual(media('line\nbreak'))
        expect(await afterRestart.load('b', 'img', async () => MISSING)).toEqual(MISSING)
    })

    it('fetches once for concurrent requests and does not store failures', async () => {
        const cache = new GeneratedMediaCache(dir)
        let fetches = 0
        const fetch = async () => { fetches += 1; return MISSING }
        await Promise.all([cache.load('a', 'img', fetch), cache.load('a', 'img', fetch)])
        expect(fetches).toBe(1)
        expect(await cache.load('a', 'img', async () => media('later'))).toEqual(media('later'))
    })

    it('still returns the media, and leaves no partial file, when storing it fails', async () => {
        const cache = new GeneratedMediaCache(dir)
        await cache.load('a', 'img', async () => media('first'))
        const [entry] = await readdir(dir)
        // A directory in the entry's place makes the final rename fail.
        await rm(join(dir, entry!))
        await mkdir(join(dir, entry!, 'blocker'), { recursive: true })
        expect(await cache.load('a', 'img', async () => media('second'))).toEqual(media('second'))
        expect(await readdir(dir)).toEqual([entry!])
    })

    it('drops expired files, and the oldest ones over the size limit', async () => {
        const cache = new GeneratedMediaCache(dir, { maxAgeMs: 60_000, maxTotalBytes: 2_500 })
        const save = async (id: string, ageSeconds: number) => {
            const before = new Set(await readdir(dir))
            await cache.load('a', id, async () => media('x'.repeat(1_000)))
            const added = (await readdir(dir)).find((name) => !before.has(name))!
            const savedAt = Date.now() / 1000 - ageSeconds
            await utimes(join(dir, added), savedAt, savedAt)
        }
        const has = async (id: string) => (await cache.load('a', id, async () => MISSING)).success

        await save('expired', 120)
        await save('older', 30)
        await cache.prune()
        expect(await has('expired')).toBe(false)
        expect(await has('older')).toBe(true)

        await save('newer', 20)
        await cache.load('a', 'newest', async () => media('x'.repeat(1_000)))
        expect(await has('older')).toBe(false)
        expect(await has('newer')).toBe(true)
        expect(await has('newest')).toBe(true)
    })
})

describe('generated media in a session', () => {
    it('is still readable after the CLI that displayed it has stopped', async () => {
        const store = new Store(':memory:')
        const registry = new RpcRegistry()
        const sockets = new Map<string, unknown>()
        const io = { of: () => ({ sockets, to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(
            store, io as never, registry, { broadcast() {} } as never, new GeneratedMediaCache(dir)
        )
        try {
            const session = engine.getOrCreateSession('media', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
            const socket = { id: 'cli', timeout: () => ({ emitWithAck: async () => JSON.stringify(media('png')) }) }
            sockets.set(socket.id, socket)
            registry.register(socket as never, rpcKey('session', session.id, `${session.id}:readGeneratedImage`), () => true)

            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session.id,
                message: {
                    id: 'm', seq: 1, localId: null, createdAt: 1,
                    content: { role: 'agent', content: { type: 'codex', data: { type: 'generated-image', imageId: 'img' } } }
                }
            } as SyncEvent)
            while ((await readdir(dir)).every((name) => name.includes('.'))) await Bun.sleep(5)
            registry.unregisterAll(socket as never)
            sockets.clear()

            expect(await engine.readGeneratedImage(session.id, 'img')).toEqual(media('png'))
        } finally {
            engine.stop()
            store.close()
        }
    })
})
