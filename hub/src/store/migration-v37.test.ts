import { expect, it, spyOn } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA_VERSION, Store } from '.'

it('backfills null session_job run_id when upgrading a v36 database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hapi-job-runid-v37-migration-'))
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
        const path = join(dir, 'hub.db')
        const seed = new Store(path)
        const { id } = seed.sessions.getOrCreateSession('legacy', { path: '/tmp' }, null, 'default')
        seed.close()
        expect(log).not.toHaveBeenCalled()

        const legacy = new Database(path)
        const now = Date.now()
        legacy.exec('PRAGMA user_version = 36;')
        legacy.prepare(
            `INSERT INTO session_jobs (
                session_id, job_key, label, status, done, total, remaining, unit, detail,
                run_id, wake_on_terminal, wake_prompt, wake_emitted_run_id,
                heartbeat_at, started_at, updated_at
             ) VALUES (?, 'stale', 'stale', 'running', NULL, NULL, NULL, NULL, NULL,
                       NULL, 0, NULL, NULL, ?, ?, ?)`
        ).run(id, now - (20 * 60 * 1000), now - (20 * 60 * 1000), now - (20 * 60 * 1000))
        legacy.close()

        const migrated = new Store(path)
        try {
            expect(log.mock.calls).toEqual([
                [`[Store] Migrating database schema from v36 to v${SCHEMA_VERSION}...`],
                [`[Store] Database schema migration complete (v36 to v${SCHEMA_VERSION}).`]
            ])
            const internalDb = (migrated as unknown as { db: Database }).db
            expect((internalDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION)
            const job = migrated.sessionJobs.get(id, 'stale')
            expect(job?.runId).toMatch(
                /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
            )
            const primary = migrated.sessionJobs.getPrimaryRunning(id)
            expect(primary?.runId).toBe(job?.runId)
        } finally {
            migrated.close()
        }
    } finally {
        log.mockRestore()
        Bun.gc(true)
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
})
