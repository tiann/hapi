import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { Database, constants } from 'bun:sqlite'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { databaseRewriteMarker, isHubStarting } from '@hapi/protocol/databaseRewrite'
import { Store } from './index'
import { convertToIncrementalVacuum, markHubStartup } from './incrementalVacuum'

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

    it('keeps concurrent startup records separate until bind or failure', () => {
        const config = { dataDir: dir, listenHost: '127.0.0.1', listenPort: 3006 }
        fs.writeFileSync(databaseRewriteMarker(dir, 3006, process.ppid), '')
        {
            using startup = markHubStartup(config)
            expect(isHubStarting(dir, 3006, process.pid)).toBe(true)
            expect(isHubStarting(dir, 3007)).toBe(false)
            startup?.[Symbol.dispose]()
            expect(isHubStarting(dir, 3006, process.pid)).toBe(false)
            expect(isHubStarting(dir, 3006, process.ppid)).toBe(true)
        }
        expect(() => {
            using startup = markHubStartup(config)
            throw new Error('bind failed')
        }).toThrow('bind failed')
        expect(isHubStarting(dir, 3006, process.pid)).toBe(false)
    })

    /** A database as an older hub leaves it, with one message still only in the WAL. */
    const createOldDatabase = () => {
        const store = new Store(path)
        const { id } = store.sessions.getOrCreateSession('s', { path: '/tmp', host: 'h' }, null, 'default')
        store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'first' } })
        store.close()
        Bun.gc(true) // Release statements retained by SQLite close_v2.
        const db = new Database(path)
        db.exec('PRAGMA journal_mode = DELETE; PRAGMA auto_vacuum = NONE; VACUUM')
        db.close(true)
        expect(autoVacuum()).toBe(0)
        const writer = new Store(path)
        writer.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'second' } })
        fs.copyFileSync(path, join(dir, 'old.db'))
        fs.copyFileSync(`${path}-wal`, join(dir, 'old.db-wal'))
        writer.close()
        path = join(dir, 'old.db')
        expect(fs.statSync(`${path}-wal`).size).toBeGreaterThan(0)
        return id
    }

    const expectIntact = (id: string) => {
        const store = new Store(path)
        expect(store.messages.getAllMessages(id)).toHaveLength(2)
        expect(store.messages.searchContent('second', 'default')).toHaveLength(1)
        store.close()
        Bun.gc(true) // Release statements retained by SQLite close_v2.
    }

    it('rewrites an old database in place, locked until it is done', () => {
        const id = createOldDatabase()
        const { ino } = fs.statSync(path)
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
        convertToIncrementalVacuum(path)
        exec.mockRestore()

        expect(String(otherWrite)).toContain('database is locked')
        expect(fs.statSync(path).ino).toBe(ino)
        expect(fs.existsSync(`${path}-wal`)).toBe(false)
        expect(autoVacuum()).toBe(2)
        expectIntact(id)
    })

    it('leaves no old WAL beside the rewritten file where SQLite keeps it, as on macOS', () => {
        const id = createOldDatabase()
        const exec = spyOn(Database.prototype, 'exec').mockImplementationOnce(function (this: Database, sql: string) {
            this.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1)
            return this.run(sql)
        })
        convertToIncrementalVacuum(path)
        exec.mockRestore()

        expect(fs.existsSync(`${path}-wal`)).toBe(false)
        expect(autoVacuum()).toBe(2)
        expectIntact(id)
    })

    it('keeps the database as it was when the disk is too full', () => {
        const id = createOldDatabase()
        const statfs = spyOn(fs, 'statfsSync').mockReturnValue({ bavail: 1, bsize: 1 } as never)
        convertToIncrementalVacuum(path)
        statfs.mockRestore()
        expect(fs.existsSync(`${path}-wal`)).toBe(false)
        expect(autoVacuum()).toBe(0)
        expectIntact(id)
    })

    it('leaves a database alone while another connection has it open', () => {
        createOldDatabase()
        const reader = new Store(path)
        convertToIncrementalVacuum(path)
        reader.close()
        expect(autoVacuum()).toBe(0)
    })
})
