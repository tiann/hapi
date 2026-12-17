import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from './index'
import {
    isNoOpAction,
    LATEST_WORK_AD_ROWS_PER_SESSION_SQL,
    openLoopBucketForWorkAdStatus
} from './workGraphOpenLoops'

const humanPrincipal = { kind: 'human' as const, id: '1' }

function ensureSession(store: Store, sessionId: string, namespace = 'default') {
    store.sessions.getOrCreateSession(
        `open-loops-test:${sessionId}`,
        { path: '/tmp/open-loops', host: 'test' },
        null,
        namespace,
        undefined,
        undefined,
        undefined,
        sessionId
    )
}

function insertWorkAd(
    store: Store,
    opts: {
        namespace?: string
        sessionId: string
        status: string
        summary?: string
        action?: string | null
        project?: string | null
        ts: number
        idempotencyKey: string
        /** When false, skip creating the sessions row (deleted-session cases). */
        ensureLivingSession?: boolean
    }
) {
    const namespace = opts.namespace ?? 'default'
    if (opts.ensureLivingSession !== false) {
        ensureSession(store, opts.sessionId, namespace)
    }
    return store.workGraph.insertEvent(
        namespace,
        {
            source_kind: 'session',
            source_ref: opts.sessionId,
            event_type: 'work_ad',
            related_session_id: opts.sessionId,
            summary: opts.summary ?? `status ${opts.status}`,
            payload_json: {
                status: opts.status,
                action: opts.action ?? null,
                project: opts.project ?? null
            },
            provenance: 'AGENT_NOTIFY_SUMMARY',
            idempotency_key: opts.idempotencyKey,
            principal: humanPrincipal
        },
        { ts: opts.ts }
    )
}

describe('isNoOpAction', () => {
    it('treats empty and known placeholders as no-ops', () => {
        expect(isNoOpAction(null)).toBe(true)
        expect(isNoOpAction('')).toBe(true)
        expect(isNoOpAction('none')).toBe(true)
        expect(isNoOpAction('Complete.')).toBe(true)
        expect(isNoOpAction('pick approach B')).toBe(false)
    })
})

describe('openLoopBucketForWorkAdStatus', () => {
    it('puts needs_decision in waiting_on_you and other open statuses in half_finished', () => {
        expect(openLoopBucketForWorkAdStatus('needs_decision')).toBe('waiting_on_you')
        expect(openLoopBucketForWorkAdStatus('blocked')).toBe('half_finished')
        expect(openLoopBucketForWorkAdStatus('failed')).toBe('half_finished')
        expect(openLoopBucketForWorkAdStatus('in_progress')).toBe('half_finished')
        expect(openLoopBucketForWorkAdStatus('unknown')).toBe('half_finished')
    })
})

describe('queryWorkGraphOpenLoops', () => {
    it('surfaces cold non-done threads, waiting-on-you first, coldest-first', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const day = 86_400_000

        const a = 'sess-a'
        const b = 'sess-b'
        const c = 'sess-c'
        const d = 'sess-d'

        // A: needs_decision 10d cold (waiting_on_you)
        insertWorkAd(store, {
            sessionId: a,
            status: 'needs_decision',
            action: 'choose target',
            project: 'web',
            ts: now - 10 * day,
            idempotencyKey: 'a1'
        })
        // B: blocked 5d cold (half_finished)
        insertWorkAd(store, {
            sessionId: b,
            status: 'blocked',
            action: 'fix flaky CI',
            project: 'cli',
            ts: now - 5 * day,
            idempotencyKey: 'b1'
        })
        // C: done — closed loop
        insertWorkAd(store, {
            sessionId: c,
            status: 'done',
            action: 'none',
            ts: now - 20 * day,
            idempotencyKey: 'c1'
        })
        // D: needs_decision 7d cold (waiting_on_you), colder than B but warmer than A
        insertWorkAd(store, {
            sessionId: d,
            status: 'needs_decision',
            action: 'approve plan',
            project: 'hub',
            ts: now - 7 * day,
            idempotencyKey: 'd1'
        })

        const result = store.workGraph.queryOpenLoops('default', { now })
        expect(result.openLoops.map((l) => l.sessionId)).toEqual([a, d, b])
        expect(result.counts).toEqual({ total: 3, waitingOnYou: 2, halfFinished: 1 })

        const first = result.openLoops[0]!
        expect(first.bucket).toBe('waiting_on_you')
        expect(first.status).toBe('needs_decision')
        expect(first.action).toBe('choose target')
        expect(first.project).toBe('web')
        expect(first.ageDays).toBe(10)

        const second = result.openLoops[1]!
        expect(second.sessionId).toBe(d)
        expect(second.bucket).toBe('waiting_on_you')

        expect(result.openLoops[2]!.bucket).toBe('half_finished')
    })

    it('uses the latest work_ad per session so a later done closes the loop', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const sessionId = 'sess-close'

        insertWorkAd(store, {
            sessionId,
            status: 'needs_decision',
            action: 'pick one',
            ts: now - 5_000,
            idempotencyKey: 'close-1'
        })
        insertWorkAd(store, {
            sessionId,
            status: 'done',
            action: 'none',
            ts: now - 1_000,
            idempotencyKey: 'close-2'
        })

        const result = store.workGraph.queryOpenLoops('default', { now })
        expect(result.openLoops).toEqual([])
        expect(result.counts.total).toBe(0)
    })

    it('nulls no-op actions but still surfaces non-done status', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        insertWorkAd(store, {
            sessionId: 'sess-noop',
            status: 'blocked',
            action: 'none',
            ts: now - 60_000,
            idempotencyKey: 'noop-1'
        })

        const result = store.workGraph.queryOpenLoops('default', { now })
        expect(result.openLoops).toHaveLength(1)
        expect(result.openLoops[0]!.action).toBeNull()
        expect(result.openLoops[0]!.status).toBe('blocked')
    })

    it('honors minAgeMs, project, bucket, and limit filters', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const day = 86_400_000

        insertWorkAd(store, {
            sessionId: 'a',
            status: 'needs_decision',
            project: 'web',
            action: 'decide',
            ts: now - 10 * day,
            idempotencyKey: 'f-a'
        })
        insertWorkAd(store, {
            sessionId: 'b',
            status: 'blocked',
            project: 'cli',
            action: 'unbreak',
            ts: now - 5 * day,
            idempotencyKey: 'f-b'
        })
        insertWorkAd(store, {
            sessionId: 'c',
            status: 'needs_decision',
            project: 'web',
            action: 'recent',
            ts: now - 1 * day,
            idempotencyKey: 'f-c'
        })

        expect(
            store.workGraph.queryOpenLoops('default', { now, minAgeMs: 4 * day })
                .openLoops.map((l) => l.sessionId)
        ).toEqual(['a', 'b'])
        expect(
            store.workGraph.queryOpenLoops('default', { now, project: 'web' })
                .openLoops.map((l) => l.sessionId)
        ).toEqual(['a', 'c'])
        expect(
            store.workGraph.queryOpenLoops('default', { now, bucket: 'half_finished' })
                .openLoops.map((l) => l.sessionId)
        ).toEqual(['b'])
        expect(
            store.workGraph.queryOpenLoops('default', { now, limit: 1 }).openLoops
        ).toHaveLength(1)
    })

    it('isolates by namespace', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        // Session ids are globally unique (PK); namespaces get distinct rows.
        insertWorkAd(store, {
            namespace: 'alpha',
            sessionId: 'sess-alpha',
            status: 'needs_decision',
            action: 'alpha only',
            ts: now - 60_000,
            idempotencyKey: 'ns-a'
        })
        insertWorkAd(store, {
            namespace: 'beta',
            sessionId: 'sess-beta',
            status: 'blocked',
            action: 'beta only',
            ts: now - 60_000,
            idempotencyKey: 'ns-b'
        })

        const alpha = store.workGraph.queryOpenLoops('alpha', { now })
        const beta = store.workGraph.queryOpenLoops('beta', { now })
        expect(alpha.openLoops).toHaveLength(1)
        expect(alpha.openLoops[0]!.action).toBe('alpha only')
        expect(beta.openLoops).toHaveLength(1)
        expect(beta.openLoops[0]!.action).toBe('beta only')
        expect(store.workGraph.queryOpenLoops('alpha', { now }).openLoops[0]!.sessionId)
            .toBe('sess-alpha')
    })

    it('ignores later client-posted work_ads so elevated status stays intact', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const sessionId = 'sess-elevated'

        insertWorkAd(store, {
            sessionId,
            status: 'done',
            action: 'none',
            ts: now - 10_000,
            idempotencyKey: 'elevated-done'
        })
        // Client HTTP work_ad (no reserved provenance) arrives later with open status.
        store.workGraph.insertEvent(
            'default',
            {
                source_kind: 'session',
                source_ref: sessionId,
                event_type: 'work_ad',
                related_session_id: sessionId,
                summary: 'client reopen attempt',
                payload_json: { status: 'needs_decision', action: 'ignore me' },
                idempotency_key: 'client-open',
                principal: humanPrincipal
            },
            { ts: now - 1_000 }
        )

        expect(store.workGraph.queryOpenLoops('default', { now }).openLoops).toEqual([])

        // Symmetric: elevated open must not be closed by a later client done.
        const openSession = 'sess-still-open'
        insertWorkAd(store, {
            sessionId: openSession,
            status: 'needs_decision',
            action: 'decide',
            ts: now - 10_000,
            idempotencyKey: 'elevated-open'
        })
        store.workGraph.insertEvent(
            'default',
            {
                source_kind: 'session',
                source_ref: openSession,
                event_type: 'work_ad',
                related_session_id: openSession,
                summary: 'client close attempt',
                payload_json: { status: 'done', action: 'none' },
                idempotency_key: 'client-done',
                principal: humanPrincipal
            },
            { ts: now - 1_000 }
        )

        const stillOpen = store.workGraph.queryOpenLoops('default', { now })
        expect(stillOpen.openLoops.map((l) => l.sessionId)).toEqual([openSession])
        expect(stillOpen.openLoops[0]!.status).toBe('needs_decision')
    })

    it('picks highest ts (not later insert of an older timestamp)', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const sessionId = 'sess-reorder'

        insertWorkAd(store, {
            sessionId,
            status: 'done',
            action: 'none',
            ts: now - 1_000,
            idempotencyKey: 'newer-done'
        })
        // Arrives later in insert order but carries an older transcript timestamp.
        insertWorkAd(store, {
            sessionId,
            status: 'blocked',
            action: 'late older',
            ts: now - 20_000,
            idempotencyKey: 'older-blocked'
        })

        expect(store.workGraph.queryOpenLoops('default', { now }).openLoops).toEqual([])
    })

    it('breaks equal timestamps with higher rowid', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const sessionId = 'sess-tie'
        const ts = now - 5_000

        insertWorkAd(store, {
            sessionId,
            status: 'needs_decision',
            action: 'first',
            ts,
            idempotencyKey: 'tie-1'
        })
        insertWorkAd(store, {
            sessionId,
            status: 'done',
            action: 'none',
            ts,
            idempotencyKey: 'tie-2'
        })

        expect(store.workGraph.queryOpenLoops('default', { now }).openLoops).toEqual([])
    })

    it('drops elevated ads whose session row was deleted', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const gone = 'sess-deleted'
        const alive = 'sess-alive'

        ensureSession(store, gone)
        insertWorkAd(store, {
            sessionId: gone,
            status: 'needs_decision',
            action: 'old deleted',
            ts: now - 10 * 86_400_000,
            idempotencyKey: 'gone-1'
        })
        expect(store.sessions.deleteSession(gone, 'default')).toBe(true)

        insertWorkAd(store, {
            sessionId: alive,
            status: 'needs_decision',
            action: 'still here',
            ts: now - 60_000,
            idempotencyKey: 'alive-1'
        })

        const result = store.workGraph.queryOpenLoops('default', { now, limit: 1 })
        expect(result.openLoops.map((l) => l.sessionId)).toEqual([alive])
        expect(result.counts.total).toBe(1)
    })

    it('picks the latest elevated ad after a deep per-session history', () => {
        const store = new Store(':memory:')
        const now = 1_700_000_000_000
        const cold = 'sess-deep-cold'
        const warm = 'sess-deep-warm'

        for (let i = 0; i < 40; i++) {
            insertWorkAd(store, {
                sessionId: cold,
                status: i === 39 ? 'needs_decision' : 'done',
                action: i === 39 ? 'decide cold' : 'none',
                ts: now - (40 - i) * 60_000,
                idempotencyKey: `cold-${i}`
            })
            insertWorkAd(store, {
                sessionId: warm,
                status: i === 39 ? 'blocked' : 'done',
                action: i === 39 ? 'unblock warm' : 'none',
                ts: now - (20 - i) * 60_000,
                idempotencyKey: `warm-${i}`
            })
        }

        const limited = store.workGraph.queryOpenLoops('default', { now, limit: 1 })
        expect(limited.counts.total).toBe(2)
        expect(limited.openLoops).toHaveLength(1)
        expect(limited.openLoops[0]!.sessionId).toBe(cold)
        expect(limited.openLoops[0]!.action).toBe('decide cold')

        const db = (store as unknown as { db: Database }).db
        const plan = db.prepare(
            `EXPLAIN QUERY PLAN ${LATEST_WORK_AD_ROWS_PER_SESSION_SQL}`
        ).all('default') as Array<{ detail: string }>
        const details = plan.map((row) => row.detail).join('\n')
        expect(details).toContain('idx_events_namespace_related_session')
        expect(details).toContain('related_session_id=?')
        expect(details).toContain('CORRELATED SCALAR SUBQUERY')
    })
})
