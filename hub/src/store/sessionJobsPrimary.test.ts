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
        expect(liveTakeover.outcome).toBe('run-conflict')
        if (liveTakeover.outcome === 'run-conflict') {
            expect(liveTakeover.job.runId).toBe('run-a')
        }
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
