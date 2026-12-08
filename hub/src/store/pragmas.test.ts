import { describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Store } from './index'

describe('Store SQLite performance pragmas', () => {
    it('configures 32 MiB page cache and in-memory temp_store on initialization', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-store-pragmas-'))
        try {
            const dbPath = join(dir, 'pragmas.db')
            const store = new Store(dbPath)
            const db: Database = (store as unknown as { db: Database }).db

            try {
                expect(db.prepare('PRAGMA cache_size').get()).toEqual({ cache_size: -32000 })
                expect(db.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
            } finally {
                store.close()
            }
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })
})
