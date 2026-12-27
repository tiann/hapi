import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import type { SessionReceipt, SessionReceiptKind, SessionReceiptOutcome, SessionReceiptState } from '@hapi/protocol'
import { prepareCached } from './statementCache'

/**
 * Receipts: "when this session's turn ends, post its reply back into that
 * one". Registered by the session that sent the message (ping_peer /
 * spawn_peer with `replyVia: 'hub'`), kept by the hub until delivered, so
 * the reply survives the sender's process exiting, a runner restart and a
 * hub restart. The hub owns the waiting; nothing here polls the model.
 */

export type StoredSessionReceipt = SessionReceipt & {
    /** Persisted once the child's reply is settled so delivery retries survive a hub restart. */
    outcome: SessionReceiptOutcome | null
    /**
     * The receipt whose message answers this one: its own id, or another's
     * when several were answered together. Null until a delivery is
     * attempted, and for receipts delivered before replies were merged.
     */
    carrierId: string | null
    /** When the outcome was settled: the task's turn was over by then, however long delivery takes after it. */
    settledAt: number | null
    /** When the child said the outcome's `text` and `latest`; null for outcomes stored without it. */
    saidAt: number[] | null
}

type DbReceiptRow = {
    id: string
    child_session_id: string
    parent_session_id: string
    task_local_id: string
    kind: string
    state: string
    created_at: number
    delivered_at: number | null
    outcome_json: string | null
}

const RECEIPT_COLUMNS = 'id, child_session_id, parent_session_id, task_local_id, kind, state, created_at, delivered_at, outcome_json'

export const SESSION_RECEIPTS_TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS session_receipts (
        id TEXT PRIMARY KEY,
        child_session_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        task_local_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        outcome_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_session_receipts_child
        ON session_receipts(child_session_id, state);
    CREATE INDEX IF NOT EXISTS idx_session_receipts_parent
        ON session_receipts(parent_session_id, state);
`

function parseOutcome(raw: string | null): SessionReceiptOutcome | null {
    if (!raw) return null
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown> | null
        if (!parsed || typeof parsed !== 'object') return null
        if (parsed.type === 'replied' && typeof parsed.text === 'string') {
            return {
                type: 'replied',
                text: parsed.text,
                ...(typeof parsed.latest === 'string' ? { latest: parsed.latest } : {}),
                ...(parsed.unconfirmed === true ? { unconfirmed: true } : {})
            }
        }
        if (parsed.type === 'no-reply') return { type: 'no-reply' }
        if (parsed.type === 'canceled') return { type: 'canceled' }
        if (parsed.type === 'died' && typeof parsed.reason === 'string') return { type: 'died', reason: parsed.reason }
    } catch {
        // Corrupt JSON falls back to recomputing from the transcript.
    }
    return null
}

/** Kept inside `outcome_json`: they only mean something together with the outcome. */
function parseDelivery(raw: string | null): Pick<StoredSessionReceipt, 'carrierId' | 'settledAt' | 'saidAt'> {
    try {
        const parsed = JSON.parse(raw ?? 'null') as { carrierId?: unknown; settledAt?: unknown; saidAt?: unknown } | null
        return {
            carrierId: typeof parsed?.carrierId === 'string' ? parsed.carrierId : null,
            settledAt: typeof parsed?.settledAt === 'number' ? parsed.settledAt : null,
            saidAt: Array.isArray(parsed?.saidAt) && parsed.saidAt.every((at) => typeof at === 'number') ? parsed.saidAt : null
        }
    } catch {
        return { carrierId: null, settledAt: null, saidAt: null }
    }
}

export function toPublicSessionReceipt(receipt: StoredSessionReceipt): SessionReceipt {
    return {
        id: receipt.id,
        childSessionId: receipt.childSessionId,
        parentSessionId: receipt.parentSessionId,
        taskLocalId: receipt.taskLocalId,
        kind: receipt.kind,
        state: receipt.state,
        createdAt: receipt.createdAt,
        deliveredAt: receipt.deliveredAt
    }
}

export function toSessionReceipt(row: DbReceiptRow): SessionReceipt {
    return {
        id: row.id,
        childSessionId: row.child_session_id,
        parentSessionId: row.parent_session_id,
        taskLocalId: row.task_local_id,
        kind: row.kind as SessionReceiptKind,
        state: row.state as SessionReceiptState,
        createdAt: row.created_at,
        deliveredAt: row.delivered_at
    }
}

function toStoredSessionReceipt(row: DbReceiptRow): StoredSessionReceipt {
    return {
        ...toSessionReceipt(row),
        outcome: parseOutcome(row.outcome_json),
        ...parseDelivery(row.outcome_json)
    }
}

export class SessionReceiptStore {
    private readonly db: Database

    constructor(db: Database) {
        this.db = db
    }

    private byId(id: string): DbReceiptRow | undefined {
        return prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts WHERE id = ?`
        ).get(id) as DbReceiptRow | undefined
    }

    get(id: string): StoredSessionReceipt | null {
        const row = this.byId(id)
        return row ? toStoredSessionReceipt(row) : null
    }

    /**
     * The receipt already answering the same message, if one exists: waiting,
     * mid-delivery, or already delivered. A delivered one stays for as long
     * as its task message is in the transcript, so a registration sent again
     * (after a lost response, or much later) finds it instead of starting a
     * second reply.
     */
    findLive(childSessionId: string, parentSessionId: string, taskLocalId: string): StoredSessionReceipt | null {
        const row = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE child_session_id = ? AND parent_session_id = ? AND task_local_id = ?
               AND state IN ('pending', 'delivering', 'delivered')
             ORDER BY created_at DESC LIMIT 1`
        ).get(childSessionId, parentSessionId, taskLocalId) as DbReceiptRow | undefined
        return row ? toStoredSessionReceipt(row) : null
    }

    insert(input: {
        childSessionId: string
        parentSessionId: string
        taskLocalId: string
        kind: SessionReceiptKind
        now: number
    }): StoredSessionReceipt {
        const id = randomUUID()
        prepareCached(this.db,
            `INSERT INTO session_receipts
                (id, child_session_id, parent_session_id, task_local_id, kind, state, created_at, delivered_at, outcome_json)
             VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`
        ).run(id, input.childSessionId, input.parentSessionId, input.taskLocalId, input.kind, input.now)
        const created = this.byId(id)
        if (!created) throw new Error('session receipt row missing after insert')
        return toStoredSessionReceipt(created)
    }

    /**
     * Persist the settled reply outcome before the first delivery/wake attempt.
     * First-write-wins so a later turn on the child cannot overwrite an
     * already-settled reply waiting for the parent to come back online.
     */
    recordOutcome(id: string, outcome: SessionReceiptOutcome, settledAt: number, saidAt?: readonly number[]): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET outcome_json = ?
             WHERE id = ? AND state IN ('pending', 'delivering') AND outcome_json IS NULL`
        ).run(JSON.stringify({ ...outcome, settledAt, saidAt }), id)
        return result.changes > 0
    }

    listPendingForChild(childSessionId: string): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE child_session_id = ? AND state = 'pending' ORDER BY created_at ASC`
        ).all(childSessionId) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** Receipts already delivered for this child, created since `since`: a later turn may have more to say. */
    listDeliveredForChild(childSessionId: string, since: number): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE child_session_id = ? AND state = 'delivered' AND created_at >= ? ORDER BY created_at ASC`
        ).all(childSessionId, since) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** Every receipt already delivered and created since `since`. */
    listDelivered(since: number): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE state = 'delivered' AND created_at >= ? ORDER BY created_at ASC`
        ).all(since) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** The reply a delivered receipt last reported, replaced once a follow-up with a newer one went out. */
    updateDeliveredOutcome(id: string, outcome: SessionReceiptOutcome): boolean {
        const current = this.get(id)
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET outcome_json = ? WHERE id = ? AND state = 'delivered'`
        ).run(JSON.stringify({
            ...outcome,
            carrierId: current?.carrierId ?? id,
            settledAt: current?.settledAt ?? current?.deliveredAt
        }), id)
        return result.changes > 0
    }

    listPendingForParent(parentSessionId: string): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts
             WHERE parent_session_id = ? AND state = 'pending' ORDER BY created_at ASC`
        ).all(parentSessionId) as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /**
     * Every receipt not settled yet, waiting or mid-delivery; read once at
     * hub start. A row left in `delivering` belongs to a process that died
     * while sending, so the start-up sweep has to see it to settle it.
     */
    listUnsettled(): StoredSessionReceipt[] {
        const rows = prepareCached(this.db,
            `SELECT ${RECEIPT_COLUMNS} FROM session_receipts WHERE state IN ('pending', 'delivering') ORDER BY created_at ASC`
        ).all() as DbReceiptRow[]
        return rows.map(toStoredSessionReceipt)
    }

    /** Children a parent is still waiting on, newest first. */
    listPendingChildSessions(parentSessionId: string): string[] {
        const rows = prepareCached(this.db,
            `SELECT child_session_id FROM session_receipts
             WHERE parent_session_id = ? AND state IN ('pending', 'delivering') ORDER BY created_at DESC`
        ).all(parentSessionId) as Array<{ child_session_id: string }>
        return rows.map((row) => row.child_session_id)
    }

    /** Sessions still waiting on this child. */
    listPendingParentSessions(childSessionId: string): string[] {
        const rows = prepareCached(this.db,
            `SELECT DISTINCT parent_session_id FROM session_receipts
             WHERE child_session_id = ? AND state IN ('pending', 'delivering')`
        ).all(childSessionId) as Array<{ parent_session_id: string }>
        return rows.map((row) => row.parent_session_id)
    }

    /**
     * Compare-and-set out of `pending`: two racing triggers deliver once.
     * `carrierId` names the receipt whose message will answer this one, so a
     * hub that dies while sending can tell afterwards whether it went out.
     */
    claim(id: string, carrierId: string = id): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'delivering', outcome_json = json_set(outcome_json, '$.carrierId', ?)
             WHERE id = ? AND state = 'pending'`
        ).run(carrierId, id)
        return result.changes > 0
    }

    /** Give a claimed receipt back, e.g. the parent's machine is offline. */
    release(id: string): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'pending' WHERE id = ? AND state = 'delivering'`
        ).run(id)
        return result.changes > 0
    }

    markDelivered(id: string, now: number): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'delivered', delivered_at = ? WHERE id = ? AND state = 'delivering'`
        ).run(now, id)
        return result.changes > 0
    }

    /**
     * Record that the reply went out, from whichever unsettled state the row
     * is in: for a previous attempt that persisted the message and then died
     * or failed before recording it (the message itself is the proof).
     */
    settleDelivered(id: string, now: number): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = 'delivered', delivered_at = ? WHERE id = ? AND state IN ('pending', 'delivering')`
        ).run(now, id)
        return result.changes > 0
    }

    /** Settle without a message (parent gone, or waited too long). */
    markUndeliverable(id: string, state: 'failed' | 'expired', now: number): boolean {
        const result = prepareCached(this.db,
            `UPDATE session_receipts SET state = ?, delivered_at = ? WHERE id = ? AND state IN ('pending', 'delivering')`
        ).run(state, now, id)
        return result.changes > 0
    }

    /**
     * Deletes receipts settled before `cutoff`. A delivered receipt stays as
     * long as its task message is still in the transcript so replaying
     * registration for that task returns the existing delivered receipt instead
     * of posting a second one.
     */
    deleteSettledBefore(cutoff: number): number {
        const result = prepareCached(this.db,
            `DELETE FROM session_receipts
             WHERE (state IN ('failed', 'expired') AND created_at < ?)
                OR (
                    state = 'delivered'
                    AND delivered_at < ?
                    AND NOT EXISTS (
                        SELECT 1 FROM messages m
                        WHERE m.session_id = session_receipts.child_session_id
                          AND m.local_id = session_receipts.task_local_id
                    )
                )`
        ).run(cutoff, cutoff)
        return result.changes
    }

    /** A merged-away session's receipts follow it to the surviving row. */
    transfer(fromSessionId: string, toSessionId: string): number {
        const child = prepareCached(this.db,
            `UPDATE session_receipts SET child_session_id = ? WHERE child_session_id = ?`
        ).run(toSessionId, fromSessionId)
        const parent = prepareCached(this.db,
            `UPDATE session_receipts SET parent_session_id = ? WHERE parent_session_id = ?`
        ).run(toSessionId, fromSessionId)
        return child.changes + parent.changes
    }
}
