import { expect, it } from 'bun:test'
import { Store } from './index'

it('projects reporting jobs before stale records, with consistent list and live primary clocks', () => {
    const store = new Store(':memory:')
    try {
        const { id } = store.sessions.getOrCreateSession('multi', { path: '/tmp' }, null, 'default')
        const jobs = store.sessionJobs
        const now = Date.now()
        for (const [i, key] of ['stale', 'first-live', 'second-live'].entries()) {
            jobs.upsert(id, key, { label: key, status: 'running' }, [1, now - 5000, now][i])
        }
        const primary = jobs.getPrimaryRunning(id)
        expect(primary).toMatchObject({ key: 'first-live', heartbeatAt: now - 5000, latestRunningHeartbeatAt: now })
        expect(jobs.getPrimaryRunningBySessionIds([id]).get(id) ?? null).toEqual(primary)
        expect(jobs.list(id)).toHaveLength(3)
    } finally { store.close() }
})

it('enforces replaceFromRunId precondition atomically across terminal retries', () => {
    const store = new Store(':memory:')
    try {
        const { id } = store.sessions.getOrCreateSession('fence', { path: '/tmp' }, null, 'default')
        const now = Date.now()
        // Absent-key create.
        const first = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-a',
            replaceFromRunId: null
        }, now)
        expect(first.outcome).toBe('upserted')
        // Second same-key detach must not take over a fresh running meter.
        const liveTakeover = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b',
            replaceFromRunId: 'run-a'
        }, now + 1_000)
        expect(liveTakeover).toMatchObject({
            outcome: 'run-conflict',
            job: { runId: 'run-a' }
        })
        const zombieAbsent = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'failed',
            runId: 'run-zombie',
            replaceFromRunId: null
        }, now + 2_000)
        expect(zombieAbsent.outcome).toBe('run-conflict')
        // Mark terminal, then a fenced reclaim of that generation is allowed.
        const failed = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'failed',
            runId: 'run-a'
        }, now + 3_000)
        expect(failed.outcome).toBe('upserted')
        const reclaim = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b',
            replaceFromRunId: 'run-a'
        }, now + 4_000)
        expect(reclaim.outcome).toBe('upserted')
        if (reclaim.outcome === 'upserted') {
            expect(reclaim.job.runId).toBe('run-b')
        }
        // Ordinary upsert without precondition still allowed.
        const legacy = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-c'
        }, now + 5_000)
        expect(legacy.outcome).toBe('upserted')
    } finally { store.close() }
})

it('backfills null run_id so terminal meters can be reclaimed', () => {
    const store = new Store(':memory:')
    try {
        const { id } = store.sessions.getOrCreateSession('legacy-run', { path: '/tmp' }, null, 'default')
        const now = Date.now()
        // Simulate a pre-runId migration row (nullable run_id left null).
        // Same harness access pattern as migration-v8/v9 store tests.
        const db = (store as unknown as { db: import('bun:sqlite').Database }).db
        db.prepare(
            `INSERT INTO session_jobs (
                session_id, job_key, label, status, done, total, remaining, unit, detail,
                run_id, wake_on_terminal, wake_prompt, wake_emitted_run_id,
                heartbeat_at, started_at, updated_at
             ) VALUES (?, 'legacy', 'legacy', 'failed', NULL, NULL, NULL, NULL, NULL,
                       NULL, 0, NULL, NULL, ?, ?, ?)`
        ).run(id, now, now, now)
        const listed = store.sessionJobs.list(id)
        expect(listed).toHaveLength(1)
        expect(listed[0]?.runId).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        )
        const reclaim = store.sessionJobs.upsert(id, 'legacy', {
            label: 'legacy',
            status: 'running',
            runId: 'run-new',
            replaceFromRunId: listed[0]!.runId!
        }, now + 1_000)
        expect(reclaim.outcome).toBe('upserted')
        if (reclaim.outcome === 'upserted') {
            expect(reclaim.job.runId).toBe('run-new')
        }
    } finally { store.close() }
})

it('omits conflict job when replaceFromRunId targets an absent key', () => {
    const store = new Store(':memory:')
    try {
        const { id } = store.sessions.getOrCreateSession('absent-fence', { path: '/tmp' }, null, 'default')
        const conflict = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b',
            replaceFromRunId: 'run-a'
        }, Date.now())
        expect(conflict.outcome).toBe('run-conflict')
        if (conflict.outcome === 'run-conflict') {
            expect(conflict.job).toBeUndefined()
        }
    } finally { store.close() }
})

it('allows replaceFromRunId reclaim of a stale running meter', () => {
    const store = new Store(':memory:')
    try {
        const { id } = store.sessions.getOrCreateSession('stale-fence', { path: '/tmp' }, null, 'default')
        const now = Date.now()
        const first = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-a',
            replaceFromRunId: null
        }, now - (16 * 60 * 1000))
        expect(first.outcome).toBe('upserted')
        const reclaim = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b',
            replaceFromRunId: 'run-a'
        }, now)
        expect(reclaim.outcome).toBe('upserted')
        if (reclaim.outcome === 'upserted') {
            expect(reclaim.job.runId).toBe('run-b')
        }
    } finally { store.close() }
})
