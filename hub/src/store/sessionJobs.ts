import { randomUUID } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { isAttachedJobStale } from '@hapi/protocol'
import type { AttachedJob, AttachedJobPatch, AttachedJobStatus, AttachedJobUpsert } from '@hapi/protocol'

import type { StoredSessionJob } from './types'

/**
 * Per-session attached jobs (tiann/hapi#1404).
 *
 * Registration-first long-running work that outlives the agent process.
 * Hub is source of truth; list chrome reads the primary `running` job.
 */

type DbJobRow = {
    session_id: string
    job_key: string
    label: string
    status: string
    done: number | null
    total: number | null
    remaining: number | null
    unit: string | null
    detail: string | null
    run_id: string | null
    wake_on_terminal: number | null
    wake_prompt: string | null
    wake_emitted_run_id: string | null
    heartbeat_at: number
    started_at: number
    updated_at: number
}

const JOB_COLUMNS = `session_id, job_key, label, status, done, total, remaining, unit, detail, run_id, wake_on_terminal, wake_prompt, wake_emitted_run_id, heartbeat_at, started_at, updated_at`

function toStored(row: DbJobRow): StoredSessionJob {
    return {
        sessionId: row.session_id,
        key: row.job_key,
        label: row.label,
        status: row.status as AttachedJobStatus,
        done: row.done ?? undefined,
        total: row.total ?? undefined,
        remaining: row.remaining ?? undefined,
        unit: row.unit ?? undefined,
        detail: row.detail ?? undefined,
        runId: row.run_id ?? undefined,
        wakeOnTerminal: row.wake_on_terminal === 1,
        wakePrompt: row.wake_prompt ?? undefined,
        wakeEmittedRunId: row.wake_emitted_run_id ?? undefined,
        heartbeatAt: row.heartbeat_at,
        startedAt: row.started_at,
        updatedAt: row.updated_at
    }
}

export function toAttachedJob(job: StoredSessionJob): AttachedJob {
    return {
        key: job.key,
        label: job.label,
        status: job.status,
        ...(job.done !== undefined ? { done: job.done } : {}),
        ...(job.total !== undefined ? { total: job.total } : {}),
        ...(job.remaining !== undefined ? { remaining: job.remaining } : {}),
        ...(job.unit !== undefined ? { unit: job.unit } : {}),
        ...(job.detail !== undefined ? { detail: job.detail } : {}),
        ...(job.runId !== undefined ? { runId: job.runId } : {}),
        ...(job.wakeOnTerminal ? { wakeOnTerminal: true } : {}),
        ...(job.wakePrompt !== undefined ? { wakePrompt: job.wakePrompt } : {}),
        heartbeatAt: job.heartbeatAt,
        startedAt: job.startedAt,
        updatedAt: job.updatedAt
    }
}

/**
 * Pre-runId migration rows have NULL run_id. Assign a stable generation so
 * list → replaceFromRunId can reclaim a terminal meter instead of sending null
 * (absent-key precondition) against an occupied key.
 */
function ensureRunId(db: Database, row: DbJobRow): DbJobRow {
    if (row.run_id) return row
    const runId = randomUUID()
    db.prepare(
        `UPDATE session_jobs
         SET run_id = ?
         WHERE session_id = ? AND job_key = ? AND run_id IS NULL`
    ).run(runId, row.session_id, row.job_key)
    return { ...row, run_id: runId }
}

export function listSessionJobs(db: Database, sessionId: string): StoredSessionJob[] {
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE session_id = ?
         ORDER BY updated_at DESC, job_key ASC`
    ).all(sessionId) as DbJobRow[]
    return rows.map((row) => toStored(ensureRunId(db, row)))
}

export function getSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string
): StoredSessionJob | null {
    const row = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE session_id = ? AND job_key = ?`
    ).get(sessionId, jobKey) as DbJobRow | undefined
    return row ? toStored(ensureRunId(db, row)) : null
}

/**
 * Batch primary running jobs for session list enrichment.
 * Returns Map sessionId → AttachedJob.
 */
export function getPrimaryRunningJobsBySessionIds(
    db: Database,
    sessionIds: string[]
): Map<string, AttachedJob> {
    const result = new Map<string, AttachedJob>()
    if (sessionIds.length === 0) return result

    const placeholders = sessionIds.map(() => '?').join(', ')
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE status = 'running' AND session_id IN (${placeholders})
         ORDER BY started_at ASC, job_key ASC`
    ).all(...sessionIds) as DbJobRow[]

    const now = Date.now()
    for (const row of rows) {
        const stored = toStored(ensureRunId(db, row))
        const prior = result.get(row.session_id)
        if (!prior) {
            result.set(row.session_id, toAttachedJob(stored))
            continue
        }
        // Prefer the oldest reporting job, keeping the oldest stale record when none report.
        const primary = isAttachedJobStale(prior, now) && !isAttachedJobStale({ heartbeatAt: row.heartbeat_at }, now)
            ? toAttachedJob(stored) : prior
        primary.latestRunningHeartbeatAt = Math.max(prior.latestRunningHeartbeatAt ?? prior.heartbeatAt, row.heartbeat_at)
        result.set(row.session_id, primary)
    }
    return result
}

export type UpsertSessionJobResult =
    | { outcome: 'upserted'; job: StoredSessionJob }
    | { outcome: 'session-not-found' }
    /** `job` omitted when the key is absent — do not invent a phantom meter. */
    | { outcome: 'run-conflict'; job?: StoredSessionJob }

export function upsertSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    body: AttachedJobUpsert,
    now: number = Date.now()
): UpsertSessionJobResult {
    const existing = getSessionJob(db, sessionId, jobKey)
    // Hub clock only — never trust client heartbeatAt (skew / future-stamp stale chrome).
    const heartbeatAt = now
    // Every PUT gets a unique run generation when creating or when the client
    // supplies a new runId. Corrective PUTs without runId preserve the active
    // generation so an in-flight supervisor keeps fencing heartbeats/terminal.
    const runId = body.runId ?? existing?.runId ?? randomUUID()
    // Explicit startedAt wins (late-attach correction). A new supervised runId
    // without startedAt uses hub now (not the sticky prior generation clock).
    // Manual PUT without runId still preserves existing.startedAt when omitted.
    const startsNewSupervisedRun =
        body.runId !== undefined && body.runId !== existing?.runId
    // Optional atomic precondition (detach/attach supervisors):
    // - null = key must be absent
    // - string = existing.runId must match
    // Omitted = ordinary upsert (foreground / legacy).
    // A matched string still refuses takeover of a fresh running meter by a
    // different runId — consecutive same-key detaches must not steal a live
    // workload's generation (clear/fail or wait for stale first).
    if (body.replaceFromRunId !== undefined) {
        if (body.replaceFromRunId === null) {
            if (existing) {
                return { outcome: 'run-conflict', job: existing }
            }
        } else if (!existing || existing.runId !== body.replaceFromRunId) {
            // Absent key: omit synthetic job so 409 cannot show a fake running meter.
            return existing
                ? { outcome: 'run-conflict', job: existing }
                : { outcome: 'run-conflict' }
        } else if (
            existing
            && existing.status === 'running'
            && !isAttachedJobStale(existing, now)
            && body.runId !== undefined
            && body.runId !== existing.runId
        ) {
            // Callers must emit a static 409 (no request argv / upsert echo).
            return { outcome: 'run-conflict', job: existing }
        }
    }
    const startedAt = body.startedAt !== undefined
        ? body.startedAt
        : (startsNewSupervisedRun ? now : (existing?.startedAt ?? now))
    const status = body.status ?? 'running'
    const wakeOnTerminal = body.wakeOnTerminal === true ? 1 : 0
    const wakePrompt = body.wakePrompt ?? null
    // New supervised generation clears prior wake claim so a reused key can wake again.
    const clearWakeClaim = startsNewSupervisedRun

    try {
        db.prepare(
            `INSERT INTO session_jobs (
                session_id, job_key, label, status, done, total, remaining, unit, detail,
                run_id, wake_on_terminal, wake_prompt, wake_emitted_run_id,
                heartbeat_at, started_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
             ON CONFLICT(session_id, job_key) DO UPDATE SET
                label = excluded.label,
                status = excluded.status,
                done = excluded.done,
                total = excluded.total,
                remaining = excluded.remaining,
                unit = excluded.unit,
                detail = excluded.detail,
                run_id = excluded.run_id,
                wake_on_terminal = excluded.wake_on_terminal,
                wake_prompt = excluded.wake_prompt,
                wake_emitted_run_id = CASE
                    WHEN ? THEN NULL
                    ELSE session_jobs.wake_emitted_run_id
                END,
                heartbeat_at = excluded.heartbeat_at,
                started_at = excluded.started_at,
                updated_at = excluded.updated_at`
        ).run(
            sessionId,
            jobKey,
            body.label,
            status,
            body.done ?? null,
            body.total ?? null,
            body.remaining ?? null,
            body.unit ?? null,
            body.detail ?? null,
            runId,
            wakeOnTerminal,
            wakePrompt,
            heartbeatAt,
            startedAt,
            now,
            clearWakeClaim ? 1 : 0
        )
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message.includes('FOREIGN KEY') || message.includes('foreign key')) {
            return { outcome: 'session-not-found' }
        }
        throw error
    }

    const job = getSessionJob(db, sessionId, jobKey)
    if (!job) {
        return { outcome: 'session-not-found' }
    }
    return { outcome: 'upserted', job }
}

export type PatchSessionJobResult =
    | { outcome: 'patched'; job: StoredSessionJob }
    | { outcome: 'not-found' }
    | { outcome: 'run-mismatch' }

export function patchSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    patch: AttachedJobPatch,
    now: number = Date.now()
): PatchSessionJobResult {
    const existing = getSessionJob(db, sessionId, jobKey)
    if (!existing) return { outcome: 'not-found' }

    if (
        patch.expectedRunId !== undefined
        && existing.runId !== patch.expectedRunId
    ) {
        return { outcome: 'run-mismatch' }
    }

    const next: StoredSessionJob = {
        ...existing,
        label: patch.label ?? existing.label,
        status: patch.status ?? existing.status,
        done: patch.done === null ? undefined : (patch.done ?? existing.done),
        total: patch.total === null ? undefined : (patch.total ?? existing.total),
        remaining: patch.remaining === null ? undefined : (patch.remaining ?? existing.remaining),
        unit: patch.unit === null ? undefined : (patch.unit ?? existing.unit),
        detail: patch.detail === null ? undefined : (patch.detail ?? existing.detail),
        wakeOnTerminal: patch.wakeOnTerminal ?? existing.wakeOnTerminal,
        wakePrompt: patch.wakePrompt === null
            ? undefined
            : (patch.wakePrompt ?? existing.wakePrompt),
        heartbeatAt: now,
        updatedAt: now
    }

    // CAS in SQL too so a concurrent PUT cannot lose the race after the JS check.
    const result = db.prepare(
        `UPDATE session_jobs SET
            label = ?, status = ?, done = ?, total = ?, remaining = ?, unit = ?, detail = ?,
            wake_on_terminal = ?, wake_prompt = ?,
            heartbeat_at = ?, updated_at = ?
         WHERE session_id = ? AND job_key = ?
           AND (? IS NULL OR run_id = ?)`
    ).run(
        next.label,
        next.status,
        next.done ?? null,
        next.total ?? null,
        next.remaining ?? null,
        next.unit ?? null,
        next.detail ?? null,
        next.wakeOnTerminal ? 1 : 0,
        next.wakePrompt ?? null,
        next.heartbeatAt,
        next.updatedAt,
        sessionId,
        jobKey,
        patch.expectedRunId ?? null,
        patch.expectedRunId ?? null
    )

    if (result.changes === 0) {
        // Row vanished or run_id raced; distinguish for callers.
        const still = getSessionJob(db, sessionId, jobKey)
        if (!still) return { outcome: 'not-found' }
        if (
            patch.expectedRunId !== undefined
            && still.runId !== patch.expectedRunId
        ) {
            return { outcome: 'run-mismatch' }
        }
        return { outcome: 'not-found' }
    }

    const job = getSessionJob(db, sessionId, jobKey)
    if (!job) return { outcome: 'not-found' }
    return { outcome: 'patched', job }
}

/** Run-scoped claim id for one-shot terminal wake (#1489). */
export function sessionJobTerminalWakeClaimId(job: StoredSessionJob): string {
    return job.runId ?? `norun:${job.startedAt}`
}

/** Provisional in-flight marker written before resume/send; delivered marker is bare claimId. */
export function sessionJobTerminalWakePendingId(claimId: string): string {
    return `pending:${claimId}`
}

export function isSessionJobTerminalWakeDelivered(
    wakeEmittedRunId: string | undefined,
    claimId: string
): boolean {
    return wakeEmittedRunId === claimId
}

/**
 * Atomically claim a one-shot terminal wake for this run (#1489).
 * Returns the job when this caller owns the wake; null if already delivered,
 * another delivery is in flight, opt-in is off, status is non-terminal, or missing.
 *
 * Persists a `pending:<claimId>` marker (not the bare claimId) so hub restart can
 * reclaim via {@link clearAbandonedProvisionalWakeClaims}. Delivery must call
 * {@link markSessionJobTerminalWakeDelivered} after send, or
 * {@link releaseSessionJobTerminalWake} on definite pre-delivery failures.
 */
export function claimSessionJobTerminalWake(
    db: Database,
    sessionId: string,
    jobKey: string
): StoredSessionJob | null {
    const existing = getSessionJob(db, sessionId, jobKey)
    if (!existing) return null
    if (!existing.wakeOnTerminal) return null
    if (existing.status !== 'completed' && existing.status !== 'failed') return null
    const claimId = sessionJobTerminalWakeClaimId(existing)
    if (isSessionJobTerminalWakeDelivered(existing.wakeEmittedRunId, claimId)) return null
    // In-flight provisional claim (this or another run) blocks until release/clearAbandoned.
    if (existing.wakeEmittedRunId?.startsWith('pending:')) return null
    const pendingId = sessionJobTerminalWakePendingId(claimId)

    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = ?
         WHERE session_id = ? AND job_key = ?
           AND wake_on_terminal = 1
           AND status IN ('completed', 'failed')
           AND wake_emitted_run_id IS NULL`
    ).run(pendingId, sessionId, jobKey)

    if (result.changes === 0) return null
    return getSessionJob(db, sessionId, jobKey)
}

/**
 * Drop a provisional wake claim so delivery can retry after recovery
 * (runner offline, resume timeout, send failure). Only clears the
 * `pending:<claimId>` marker — a delivered bare claimId is left alone.
 */
export function releaseSessionJobTerminalWake(
    db: Database,
    sessionId: string,
    jobKey: string,
    expectedClaimId: string
): boolean {
    const pendingId = sessionJobTerminalWakePendingId(expectedClaimId)
    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = NULL
         WHERE session_id = ? AND job_key = ?
           AND wake_emitted_run_id = ?`
    ).run(sessionId, jobKey, pendingId)
    return result.changes > 0
}

/**
 * Persist durable delivery after the wake prompt is stored. Only advances
 * `pending:<claimId>` → bare `claimId`.
 */
export function markSessionJobTerminalWakeDelivered(
    db: Database,
    sessionId: string,
    jobKey: string,
    claimId: string
): boolean {
    const pendingId = sessionJobTerminalWakePendingId(claimId)
    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = ?
         WHERE session_id = ? AND job_key = ?
           AND wake_emitted_run_id = ?`
    ).run(claimId, sessionId, jobKey, pendingId)
    return result.changes > 0
}

/**
 * Hub restart / recovery: clear abandoned in-flight markers so
 * {@link listPendingTerminalWakes} can reclaim them. Delivered bare claimIds stay.
 */
export function clearAbandonedProvisionalWakeClaims(db: Database): number {
    const result = db.prepare(
        `UPDATE session_jobs SET wake_emitted_run_id = NULL
         WHERE wake_emitted_run_id LIKE 'pending:%'`
    ).run()
    return result.changes
}

/**
 * Opted-in terminal jobs whose wake has not been durably delivered for the
 * current run. Provisional `pending:*` rows are included (caller should clear
 * abandoned markers first on hub start).
 */
export function listPendingTerminalWakes(db: Database, sessionId?: string): StoredSessionJob[] {
    const rows = db.prepare(
        `SELECT ${JOB_COLUMNS}
         FROM session_jobs
         WHERE wake_on_terminal = 1
           AND status IN ('completed', 'failed')
           AND (
             wake_emitted_run_id IS NULL
             OR wake_emitted_run_id LIKE 'pending:%'
             OR wake_emitted_run_id != COALESCE(run_id, 'norun:' || CAST(started_at AS TEXT))
           )
           ${sessionId === undefined ? '' : 'AND session_id = ?'}
         ORDER BY updated_at ASC, job_key ASC`
    ).all(...(sessionId === undefined ? [] : [sessionId])) as DbJobRow[]
    return rows.map(toStored)
}

export type DeleteSessionJobResult =
    | { outcome: 'deleted' }
    | { outcome: 'not-found' }
    | { outcome: 'run-mismatch' }

export function deleteSessionJob(
    db: Database,
    sessionId: string,
    jobKey: string,
    expectedRunId?: string
): DeleteSessionJobResult {
    const existing = getSessionJob(db, sessionId, jobKey)
    if (!existing) return { outcome: 'not-found' }
    if (
        expectedRunId !== undefined
        && existing.runId !== expectedRunId
    ) {
        return { outcome: 'run-mismatch' }
    }

    const result = db.prepare(
        `DELETE FROM session_jobs
         WHERE session_id = ? AND job_key = ?
           AND (? IS NULL OR run_id = ?)`
    ).run(
        sessionId,
        jobKey,
        expectedRunId ?? null,
        expectedRunId ?? null
    )

    if (result.changes === 0) {
        const still = getSessionJob(db, sessionId, jobKey)
        if (!still) return { outcome: 'not-found' }
        return { outcome: 'run-mismatch' }
    }
    return { outcome: 'deleted' }
}

export type SessionJobKeyRedirect = {
    fromKey: string
    toKey: string
}

export type TransferSessionJobsResult = {
    moved: number
    collided: number
    /** Source keys remapped on the target so two live supervisors stay isolated. */
    keyRedirects: SessionJobKeyRedirect[]
}

const JOB_KEY_MAX = 128

/** Allocate `base.<fromShort>` (then `.N`) that fits JOB_KEY_MAX and is free on target. */
export function allocateRemappedJobKey(
    db: Database,
    toSessionId: string,
    fromSessionId: string,
    fromKey: string
): string {
    const short = fromSessionId.replace(/-/g, '').slice(0, 8) || 'src'
    const suffix0 = `.${short}`
    const base = fromKey.slice(0, Math.max(1, JOB_KEY_MAX - suffix0.length))
    let candidate = `${base}${suffix0}`
    let n = 0
    while (getSessionJob(db, toSessionId, candidate)) {
        n += 1
        const suffix = `.${short}.${n}`
        candidate = `${fromKey.slice(0, Math.max(1, JOB_KEY_MAX - suffix.length))}${suffix}`
    }
    return candidate
}

/**
 * Re-point jobs during session merge (same contract as scratchlist transfer).
 * Call BEFORE deleteSession so CASCADE does not race the move.
 */
export function transferSessionJobs(
    db: Database,
    fromSessionId: string,
    toSessionId: string
): TransferSessionJobsResult {
    if (fromSessionId === toSessionId) {
        return { moved: 0, collided: 0, keyRedirects: [] }
    }
    const rows = listSessionJobs(db, fromSessionId)
    let moved = 0
    let collided = 0
    const keyRedirects: SessionJobKeyRedirect[] = []

    for (const job of rows) {
        const existing = getSessionJob(db, toSessionId, job.key)
        if (existing) {
            const sourceRunning = job.status === 'running'
            const targetRunning = existing.status === 'running'
            // Two live supervisors still PATCH the pre-merge key via session
            // redirect. Collapsing them would let the loser terminal-mark the
            // winner — keep both under distinct keys and record a key remap.
            if (sourceRunning && targetRunning) {
                const toKey = allocateRemappedJobKey(db, toSessionId, fromSessionId, job.key)
                db.prepare(
                    `UPDATE session_jobs SET session_id = ?, job_key = ?
                     WHERE session_id = ? AND job_key = ?`
                ).run(toSessionId, toKey, fromSessionId, job.key)
                keyRedirects.push({ fromKey: job.key, toKey })
                moved += 1
                collided += 1
                continue
            }
            // Prefer a live source over a terminal target. When both are
            // terminal (incl. completed vs failed), prefer the newer updatedAt.
            const sourceWins =
                (sourceRunning && !targetRunning)
                || (!sourceRunning && !targetRunning && job.updatedAt > existing.updatedAt)
            if (sourceWins) {
                db.prepare('DELETE FROM session_jobs WHERE session_id = ? AND job_key = ?')
                    .run(toSessionId, job.key)
                db.prepare(
                    `UPDATE session_jobs SET session_id = ?
                     WHERE session_id = ? AND job_key = ?`
                ).run(toSessionId, fromSessionId, job.key)
                // Identity map so a later B→C remap can compose A→…→remapped key
                // instead of leaving A pointed at C's unrelated same-key job.
                keyRedirects.push({ fromKey: job.key, toKey: job.key })
                moved += 1
            } else {
                db.prepare('DELETE FROM session_jobs WHERE session_id = ? AND job_key = ?')
                    .run(fromSessionId, job.key)
            }
            collided += 1
            continue
        }
        db.prepare(
            `UPDATE session_jobs SET session_id = ?
             WHERE session_id = ? AND job_key = ?`
        ).run(toSessionId, fromSessionId, job.key)
        // No collision: still record identity so A→B→C chains compose when a
        // later merge remaps the key (HAPI Bot Major on #1424).
        keyRedirects.push({ fromKey: job.key, toKey: job.key })
        moved += 1
    }

    return { moved, collided, keyRedirects }
}
