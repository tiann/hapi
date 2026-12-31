import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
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
        const checkpoint = spyOn(store, 'checkpoint').mockReturnValueOnce(false)
        await engine.releaseFreePages()
        expect(checkpoint).toHaveBeenCalledTimes(1)
        await engine.releaseFreePages()
        expect(checkpoint).toHaveBeenCalledTimes(2)
        engine.stop()

        expect(before).toBeGreaterThan(10_000_000)
        expect(fs.statSync(path).size).toBeLessThan(before / 5)
        store.close()
    })
})
