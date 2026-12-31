import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from '../sync/syncEngine'
import { Store } from './index'

describe('incremental vacuum', () => {
    let dir: string
    let path: string

    beforeEach(() => {
        dir = fs.mkdtempSync(join(tmpdir(), 'hapi-vacuum-'))
        path = join(dir, 'hapi.db')
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    it('checkpoints completed steps after a full disk and retries before further writes', async () => {
        const store = new Store(path)
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        let writes = 0
        let checkpoints = 0
        store.freePageCount = () => 5000
        store.releaseFreePages = () => {
            if (++writes === 2) throw new Error('SQLITE_FULL')
            return writes === 1
        }
        store.checkpoint = () => ++checkpoints === 3
        try {
            await engine.releaseFreePages()
            expect(checkpoints).toBe(1)
            await engine.releaseFreePages()
            expect(writes).toBe(2)
            await engine.releaseFreePages()
            expect(checkpoints).toBe(3)
            expect(writes).toBe(3)
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('shrinks the file after a large delete', async () => {
        const store = new Store(path)
        const { id } = store.sessions.getOrCreateSession('s', { path: '/tmp', host: 'h' }, null, 'default')
        store.runInTransaction(() => {
            for (let i = 0; i < 1_000; i++) {
                store.messages.addMessage(id, { blob: crypto.getRandomValues(Buffer.alloc(15_000)).toString('base64') })
            }
        })
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        store.sessions.deleteSession(id, 'default')
        store.checkpoint()
        const before = fs.statSync(path).size

        // A reader can prevent the first checkpoint from truncating the file.
        const reader = new Database(path, { readonly: true })
        reader.exec('BEGIN; SELECT COUNT(*) FROM messages')
        const free = store.freePageCount()
        try {
            await engine.releaseFreePages()
            const remaining = store.freePageCount()
            expect(remaining).toBeLessThan(free)
            expect(free - remaining).toBeLessThanOrEqual(500)
            await engine.releaseFreePages()
            expect(store.freePageCount()).toBe(remaining)
            expect(fs.statSync(`${path}-wal`).size).toBeGreaterThan(0)
        } finally {
            reader.close(true)
        }
        await engine.releaseFreePages()
        engine.stop()

        expect(before).toBeGreaterThan(10_000_000)
        expect(fs.statSync(path).size + fs.statSync(`${path}-wal`).size).toBeLessThan(before / 5)
        store.close()
    })
})
