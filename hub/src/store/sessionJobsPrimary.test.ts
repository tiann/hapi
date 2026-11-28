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

it('rejects PUT that would replace a fresh running generation with another runId', () => {
    const store = new Store(':memory:')
    try {
        const { id } = store.sessions.getOrCreateSession('fence', { path: '/tmp' }, null, 'default')
        const now = Date.now()
        const first = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-a'
        }, now)
        expect(first.outcome).toBe('upserted')
        const conflict = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b'
        }, now + 1_000)
        expect(conflict.outcome).toBe('run-conflict')
        if (conflict.outcome === 'run-conflict') {
            expect(conflict.job.runId).toBe('run-a')
        }
        // Stale running may be replaced.
        const staleNow = now + 60 * 60 * 1000
        const replaced = store.sessionJobs.upsert(id, 'drain', {
            label: 'drain',
            status: 'running',
            runId: 'run-b'
        }, staleNow)
        expect(replaced.outcome).toBe('upserted')
        if (replaced.outcome === 'upserted') {
            expect(replaced.job.runId).toBe('run-b')
        }
    } finally { store.close() }
})
