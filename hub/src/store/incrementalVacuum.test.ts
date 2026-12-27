import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database, constants } from 'bun:sqlite'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { databaseRewriteMarker, getRewritingHubPid } from '@hapi/protocol/databaseRewrite'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from '../sync/syncEngine'
import { Store } from './index'
import { convertToIncrementalVacuum } from './incrementalVacuum'

describe('incremental vacuum', () => {
    let dir: string
    let path: string

    beforeEach(() => {
        dir = fs.mkdtempSync(join(tmpdir(), 'hapi-vacuum-'))
        path = join(dir, 'hapi.db')
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    const autoVacuum = () => {
        const db = new Database(path, { readonly: true })
        const mode = (db.query('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum
        db.close(true)
        return mode
    }

    /** Swaps in copies of the files as they are now, like after a kill; open connections keep the old ones. */
    const detach = () => {
        fs.cpSync(dir, `${dir}-copy`, { recursive: true })
        fs.rmSync(dir, { recursive: true })
        fs.renameSync(`${dir}-copy`, dir)
    }

    /** A database as an older hub leaves it, with one message still only in the WAL. */
    const createOldDatabase = () => {
        const store = new Store(path)
        const { id } = store.sessions.getOrCreateSession('s', { path: '/tmp', host: 'h' }, null, 'default')
        store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'first' } })
        detach()
        const db = new Database(path)
        db.exec('PRAGMA journal_mode = DELETE; PRAGMA auto_vacuum = NONE; VACUUM')
        db.close(true)
        expect(autoVacuum()).toBe(0)
        const writer = new Store(path)
        writer.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'second' } })
        detach()
        expect(fs.statSync(`${path}-wal`).size).toBeGreaterThan(0)
        return id
    }

    const expectIntact = (id: string) => {
        const store = new Store(path)
        expect(store.messages.getAllMessages(id)).toHaveLength(2)
        expect(store.messages.searchContent('second', 'default')).toHaveLength(1)
        store.close()
    }

    it('rewrites an old database in place, locked until it is done', () => {
        const id = createOldDatabase()
        const { ino } = fs.statSync(path)
        const originalExec = Database.prototype.exec
        let otherWrite: unknown
        // Left by a killed hub that had the same process id, as in a container.
        fs.writeFileSync(databaseRewriteMarker(dir), String(process.pid))
        const announced: unknown[] = []
        const exec = spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql: string) {
            announced.push(getRewritingHubPid(dir))
            const result = originalExec.call(this, sql)
            if (sql === 'VACUUM') {
                const other = new Database(path)
                try {
                    other.run('DELETE FROM messages')
                } catch (error) {
                    otherWrite = error
                }
                other.close(true)
            }
            return result
        })
        convertToIncrementalVacuum(path, dir)
        exec.mockRestore()

        expect(new Set(announced)).toEqual(new Set([process.pid]))
        expect(String(otherWrite)).toContain('database is locked')
        expect(fs.statSync(path).ino).toBe(ino)
        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(autoVacuum()).toBe(2)
        expectIntact(id)
    })

    it('leaves no old WAL beside the rewritten file where SQLite keeps it, as on macOS', () => {
        const id = createOldDatabase()
        const exec = spyOn(Database.prototype, 'exec').mockImplementationOnce(function (this: Database, sql: string) {
            this.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)
            return this.run(sql)
        })
        convertToIncrementalVacuum(path, dir)
        exec.mockRestore()

        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(autoVacuum()).toBe(2)
        expectIntact(id)
    })

    it('keeps the database as it was when the disk is too full or the rewrite cannot start', () => {
        const id = createOldDatabase()
        const statfs = spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 1 } as never)
        convertToIncrementalVacuum(path, dir)
        statfs.mockRestore()
        // Something else at the path of the marker, which cannot be removed either.
        fs.mkdirSync(databaseRewriteMarker(dir))
        convertToIncrementalVacuum(path, dir)
        fs.rmdirSync(databaseRewriteMarker(dir))

        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(autoVacuum()).toBe(0)
        expectIntact(id)
    })

    it('leaves a database alone while another connection has it open', () => {
        createOldDatabase()
        new Store(path)
        convertToIncrementalVacuum(path, dir)
        detach()
        expect(autoVacuum()).toBe(0)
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

        await engine.releaseFreePages()
        engine.stop()

        expect(before).toBeGreaterThan(10_000_000)
        expect(fs.statSync(path).size).toBeLessThan(before / 5)
        store.close()
    })
})
