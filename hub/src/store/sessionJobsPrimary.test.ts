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
        // Delayed absent-key PUT after a retry must not clobber.
        const retry = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b',
            replaceFromRunId: 'run-a'
        }, now + 1_000)
        expect(retry.outcome).toBe('upserted')
        if (retry.outcome === 'upserted') {
            expect(retry.job.runId).toBe('run-b')
        }
        const zombieAbsent = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'failed',
            runId: 'run-zombie',
            replaceFromRunId: null
        }, now + 2_000)
        expect(zombieAbsent.outcome).toBe('run-conflict')
        // Ordinary upsert without precondition still allowed.
        const legacy = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-c'
        }, now + 3_000)
        expect(legacy.outcome).toBe('upserted')
    } finally { store.close() }
})
