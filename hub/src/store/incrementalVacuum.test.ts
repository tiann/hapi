import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database, constants } from 'bun:sqlite'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

    it('rewrites an old database, replacing a partial copy left by a kill', () => {
        const id = createOldDatabase()
        fs.writeFileSync(`${path}.vacuum`, 'partial copy')
        fs.writeFileSync(`${path}.vacuum-journal`, 'partial journal')

        convertToIncrementalVacuum(path)

        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(fs.statSync(path).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
        expect(autoVacuum()).toBe(2)
        expectIntact(id)
    })

    it('rewrites in place on Windows, locked until it is done', () => {
        const id = createOldDatabase()
        const { ino } = fs.statSync(path)
        const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
        const originalExec = Database.prototype.exec
        let otherWrite: unknown
        const exec = spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql: string) {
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
        Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
        try {
            convertToIncrementalVacuum(path)
        } finally {
            Object.defineProperty(process, 'platform', platform)
            exec.mockRestore()
        }

        expect(String(otherWrite)).toContain('database is locked')
        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(fs.statSync(path).ino).toBe(ino)
        expect(autoVacuum()).toBe(2)
        // A kill after the rewrite leaves its marker, which the next start removes.
        fs.writeFileSync(`${path}.vacuum`, '')
        convertToIncrementalVacuum(path)
        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expectIntact(id)
    })

    it('leaves no old WAL beside the new file where SQLite keeps it, as on macOS', () => {
        const id = createOldDatabase()
        const exec = spyOn(Database.prototype, 'exec').mockImplementationOnce(function (this: Database, sql: string) {
            this.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)
            return this.run(sql)
        })
        convertToIncrementalVacuum(path)
        exec.mockRestore()

        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(autoVacuum()).toBe(2)
        expectIntact(id)
    })

    it('keeps the original when the disk is too full or the copy cannot be made or swapped in', () => {
        const id = createOldDatabase()
        const statfs = spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 1 } as never)
        convertToIncrementalVacuum(path)
        statfs.mockRestore()
        const rename = spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('rename failed') })
        convertToIncrementalVacuum(path)
        rename.mockRestore()
        // Something else at the path of the copy, which cannot be removed either.
        fs.mkdirSync(`${path}.vacuum`)
        convertToIncrementalVacuum(path)
        fs.rmdirSync(`${path}.vacuum`)

        expect(fs.readdirSync(dir)).toEqual(['hapi.db'])
        expect(autoVacuum()).toBe(0)
        expectIntact(id)
    })

    it('leaves a database alone while another connection has it open', () => {
        createOldDatabase()
        new Store(path)
        convertToIncrementalVacuum(path)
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
