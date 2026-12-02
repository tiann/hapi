import type { Database } from 'bun:sqlite'

/**
 * Cold open-loops lens over the A2A work-graph ledger (#2733).
 *
 * A cold open loop = a session whose *latest* `work_ad` has status ≠ `done`
 * (self-populated from AGENT_NOTIFY_SUMMARY elevation). No new tables —
 * same substrate as notify ingest.
 */

export type WorkGraphOpenLoopBucket = 'waiting_on_you' | 'half_finished'

export type WorkGraphOpenLoop = {
    sessionId: string
    eventId: string
    status: string
    action: string | null
    project: string | null
    summary: string | null
    lastTs: number
    ageMs: number
    ageDays: number
    bucket: WorkGraphOpenLoopBucket
}

export type WorkGraphOpenLoopsResult = {
    openLoops: WorkGraphOpenLoop[]
    counts: { total: number; waitingOnYou: number; halfFinished: number }
}

export type QueryWorkGraphOpenLoopsArgs = {
    minAgeMs?: number
    bucket?: WorkGraphOpenLoopBucket
    project?: string
    limit?: number
    /** Injected for tests; defaults to Date.now(). */
    now?: number
}

/**
 * No-op `action` placeholders agents stuff into a done-shaped summary.
 * Matching is trimmed / lowercased / trailing-punctuation-stripped.
 */
const NO_OP_ACTION_VALUES = new Set([
    '',
    'none',
    'n/a',
    'na',
    'nil',
    'nothing',
    'no action',
    'no further action',
    'no followup',
    'no follow-up',
    'no follow up',
    'no-op',
    'noop',
    'complete',
    'completed',
    'done',
    'finished',
    'optional',
    'tbd'
])

export function isNoOpAction(action: string | null | undefined): boolean {
    if (action == null) return true
    const normalized = action
        .trim()
        .toLowerCase()
        .replace(/[.\-!\s\u2013\u2014]+$/g, '')
        .trim()
    return normalized.length === 0 || NO_OP_ACTION_VALUES.has(normalized)
}

/** needs_decision = operator owes a call; everything else open is half-finished. */
export function openLoopBucketForWorkAdStatus(status: string): WorkGraphOpenLoopBucket {
    return status === 'needs_decision' ? 'waiting_on_you' : 'half_finished'
}

type LatestWorkAdRow = {
    id: string
    ts: number
    summary: string | null
    payload_json: string | null
    related_session_id: string
}

function parsePayload(raw: string | null): Record<string, unknown> | null {
    if (raw == null) return null
    try {
        const parsed = JSON.parse(raw) as unknown
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null
    } catch {
        return null
    }
}

function stringField(payload: Record<string, unknown> | null, key: string): string | null {
    const value = payload?.[key]
    return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Latest elevated `work_ad` per living session in a namespace.
 *
 * Starts from `sessions` so hard-deleted rows drop out (ledger ads are
 * retained after deleteSession). For each living session, an indexed
 * `ORDER BY ts DESC, rowid DESC LIMIT 1` seek picks the winner id via
 * `idx_events_namespace_related_session`, then the outer join loads
 * summary/payload only for that row - deep ad history never carries wide
 * columns through a full-partition window.
 *
 * Only `provenance = 'AGENT_NOTIFY_SUMMARY'` rows count — HTTP-posted
 * client work_ads must not reopen or close a session's notify status.
 * Winner = highest `ts`, then highest `rowid` on ties (late-arriving older
 * transcript timestamps lose to the newer elevation).
 *
 * No row cap here — one row per session. The caller applies `limit` only to
 * the final openLoops slice after filtering.
 */
export const LATEST_WORK_AD_ROWS_PER_SESSION_SQL = `
    SELECT e.id, e.ts, e.summary, e.payload_json, e.related_session_id
    FROM sessions s
    INNER JOIN events e ON e.rowid = (
        SELECT e2.rowid
        FROM events e2
        WHERE e2.namespace = s.namespace
          AND e2.related_session_id = s.id
          AND e2.event_type = 'work_ad'
          AND e2.provenance = 'AGENT_NOTIFY_SUMMARY'
        ORDER BY e2.ts DESC, e2.rowid DESC
        LIMIT 1
    )
    WHERE s.namespace = ?
`

export function listLatestWorkAdRowsPerSession(
    db: Database,
    namespace: string
): LatestWorkAdRow[] {
    return db.prepare(LATEST_WORK_AD_ROWS_PER_SESSION_SQL).all(namespace) as LatestWorkAdRow[]
}

/**
 * Neglect-axis query: open = latest work_ad status ≠ done.
 * Waiting-on-you first, then half-finished; each coldest-first.
 */
export function queryWorkGraphOpenLoops(
    db: Database,
    namespace: string,
    args: QueryWorkGraphOpenLoopsArgs = {}
): WorkGraphOpenLoopsResult {
    const now = args.now ?? Date.now()
    const minAgeMs = args.minAgeMs ?? 0
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 100)

    const loops: WorkGraphOpenLoop[] = []
    for (const row of listLatestWorkAdRowsPerSession(db, namespace)) {
        const payload = parsePayload(row.payload_json)
        const status = stringField(payload, 'status') ?? 'unknown'
        if (status === 'done') continue

        const rawAction = stringField(payload, 'action')
        const action = rawAction && !isNoOpAction(rawAction) ? rawAction.trim() : null
        const project = stringField(payload, 'project')
        if (args.project && project !== args.project) continue

        const ageMs = Math.max(0, now - row.ts)
        if (ageMs < minAgeMs) continue

        const bucket = openLoopBucketForWorkAdStatus(status)
        if (args.bucket && bucket !== args.bucket) continue

        loops.push({
            sessionId: row.related_session_id,
            eventId: row.id,
            status,
            action,
            project,
            summary: row.summary,
            lastTs: row.ts,
            ageMs,
            ageDays: Math.round((ageMs / 86_400_000) * 10) / 10,
            bucket
        })
    }

    const bucketRank = (b: WorkGraphOpenLoopBucket): number => (b === 'waiting_on_you' ? 0 : 1)
    loops.sort((a, b) => bucketRank(a.bucket) - bucketRank(b.bucket) || b.ageMs - a.ageMs)

    const waitingOnYou = loops.filter((l) => l.bucket === 'waiting_on_you').length
    return {
        openLoops: loops.slice(0, limit),
        counts: {
            total: loops.length,
            waitingOnYou,
            halfFinished: loops.length - waitingOnYou
        }
    }
}
