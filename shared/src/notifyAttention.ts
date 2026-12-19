/**
 * Blocked-agent attention derived from the agent's `AGENT_NOTIFY_SUMMARY`
 * footer (see `extractNotifySummary` in `./messages`).
 *
 * This is a distinct axis from `SessionAttention` (permission / input /
 * background / unread): those describe a session that is *live and waiting on
 * a click*, this describes a turn that *ended* with the agent declaring it
 * cannot proceed. Both can be true at once, so they never contend — the web
 * list renders them in different visual channels.
 */

/** Note (`action`, else `summary`) carried onto the session list for tooltips. */
export const NOTIFY_NOTE_MAX_CHARS = 160

/**
 * Notify statuses that mean "a human is needed before this can continue".
 *
 * Deliberately wider than the documented contract vocabulary, because agents
 * emit synonyms in practice. Measured on a 683-session fleet: `pending` (92)
 * and `completed` (2) both occur and neither is in the contract. Treating an
 * unrecognised status as blocking would cry wolf, and treating `pending` as
 * unrecognised would miss the single most common waiting signal there is.
 */
export const BLOCKING_NOTIFY_STATUSES: readonly string[] = [
    'blocked',
    // Self-reported stuck; the hub's work_ad mapping already folds this to blocked.
    'stalled',
    // "There is a question that needs answering" / "I need a call from you".
    'needs_decision',
    'needs_review',
    'awaiting_review',
    // Errors are blockers too — nothing proceeds until someone looks.
    'failed',
    'error',
    // Not in the contract, but the most-emitted waiting status in the wild.
    'pending',
    'waiting',
    'needs_input',
    'blocked_on_operator'
]

/**
 * Statuses that explicitly mean "no human needed". Kept separate from
 * "unrecognised" so a new synonym for done cannot start alarming, and so
 * `completed` (non-contract, observed) clears a prior blocked report.
 */
export const NON_BLOCKING_NOTIFY_STATUSES: readonly string[] = [
    'done',
    'completed',
    'complete',
    'success',
    'ok',
    'in_progress',
    'running',
    'started',
    'stale'
]

/** Back-compat alias: the original narrow set. Prefer BLOCKING_NOTIFY_STATUSES. */
export const BLOCKED_NOTIFY_STATUSES: readonly string[] = ['blocked', 'stalled']

/**
 * How a blocking status should be presented. Collapses synonyms onto the small
 * set of chips the session list actually draws.
 */
export type NotifyBlockReason = 'blocked' | 'stalled' | 'needs_decision' | 'needs_review' | 'failed'

const NOTIFY_BLOCK_REASON: Record<string, NotifyBlockReason> = {
    blocked: 'blocked',
    pending: 'blocked',
    waiting: 'blocked',
    needs_input: 'blocked',
    blocked_on_operator: 'blocked',
    stalled: 'stalled',
    needs_decision: 'needs_decision',
    needs_review: 'needs_review',
    awaiting_review: 'needs_review',
    failed: 'failed',
    error: 'failed'
}

export function getNotifyBlockReason(status: string | null | undefined): NotifyBlockReason | null {
    const normalized = normalizeNotifyStatus(status)
    if (normalized === '' || !BLOCKING_NOTIFY_STATUSES.includes(normalized)) return null
    return NOTIFY_BLOCK_REASON[normalized] ?? 'blocked'
}

export function isNonBlockingNotifyStatus(status: string | null | undefined): boolean {
    return NON_BLOCKING_NOTIFY_STATUSES.includes(normalizeNotifyStatus(status))
}

/**
 * How long blocked chrome stays loud. Past this a row demotes to a muted
 * variant (still counted, still filterable) so an abandoned session does not
 * hold a permanent alarm. Matches the work-graph work_ad default TTL.
 */
export const BLOCKED_NOTIFY_STALE_MS = 24 * 60 * 60 * 1000

/** Max length of an operator's manual-unblock rationale. */
export const BLOCKED_ACK_REASON_MAX_CHARS = 500

/**
 * Operator's manual "this is not blocked" acknowledgement (#1717).
 *
 * A watermark rather than a flag, so it survives the next blocker: anything
 * reported at or before `at` is dismissed, anything newer blocks again. That
 * makes one uniform mechanism cover both blocker sources — a stale notify
 * footer and an abandoned prompt — without the UI needing to know which it is.
 *
 * `reason` is mandatory by design. Replying to an agent carries the rationale
 * implicitly (it is right there in the transcript); dismissing silently would
 * leave the event log with a state change and no "why".
 */
export type SessionBlockedAck = {
    at: number
    reason: string
    /**
     * Identity of the blocker the operator actually dismissed.
     *
     * A bare timestamp watermark cannot tell two blockers apart, so it
     * suppressed everything older than itself — including a blocker belonging
     * to the other session in a merge, or one that arrived while the dialog
     * was open. `notify:<at>` for a self-reported footer, `request:<id>` for a
     * prompt. Absent on rows written before this existed, which fall back to
     * the old watermark behaviour.
     *
     * A SET, not one value: a session can hold several prompts at once, and
     * dismissing the newer one then the older one must leave both dismissed.
     * With a single slot the second dismissal overwrote the first — and,
     * because the write was timestamp-monotonic, dismissing the older prompt
     * failed outright.
     */
    keys?: string[] | null
}

/**
 * Hub advisory that a cited blocker appears resolved (#2966 / #2967).
 *
 * Inference proposes; the operator disposes via the existing manual
 * blocked-ack path (including bulk dismiss). Never an acknowledgement —
 * the session stays in Blocked until a human writes one.
 */
export type SessionBlockerResolutionHint = {
    /** Hub epoch ms when the sweep published this hint. */
    at: number
    /** Machine-readable reason (stable `auto-resolved:` prefix). */
    reason: string
    /** Footer `at` the hint was evaluated against. */
    observedAt: number
    /** Footer ack key (`notify:<at>`) for a subsequent manual dismiss. */
    observedKey: string
    /** Footer status at evaluate time. */
    observedStatus: string
    /** Footer note at evaluate time (may be clipped). */
    observedNote: string | null
    /**
     * Hub-assigned identity for this publication. A replacement hint under the
     * same footer key gets a new revision, so a frozen confirm cannot ack it.
     */
    revision: number
    /**
     * True when the cited evidence can change back (closed issue). Merged PRs
     * are terminal: those hints are not TTL-expired.
     */
    reopenable: boolean
}

/** Stable identity for a self-reported footer. */
export function notifyBlockerKey(at: number): string {
    return `notify:${at}`
}

/** Stable identity for a prompt the agent is parked on. */
export function requestBlockerKey(requestId: string): string {
    return `request:${requestId}`
}

/** Last `AGENT_NOTIFY_SUMMARY` footer seen for a session. */
export type SessionNotifySignal = {
    /** Raw self-reported status, lowercased. Kept verbatim so new vocabulary
     *  survives a hub older than the agent emitting it. */
    status: string
    /** Epoch ms of the message carrying the footer. */
    at: number
    /** Short operator-facing hint; only stored for blocked statuses. */
    note: string | null
}

export function normalizeNotifyStatus(status: string | null | undefined): string {
    return typeof status === 'string' ? status.trim().toLowerCase() : ''
}

export function isBlockedNotifyStatus(status: string | null | undefined): boolean {
    return getNotifyBlockReason(status) !== null
}

export function clampNotifyNote(note: string | null | undefined): string | null {
    if (typeof note !== 'string') return null
    const trimmed = note.trim()
    if (trimmed.length === 0) return null
    return trimmed.length <= NOTIFY_NOTE_MAX_CHARS
        ? trimmed
        : `${trimmed.slice(0, NOTIFY_NOTE_MAX_CHARS - 1)}…`
}

/**
 * Pick the operator-facing note from a notify footer.
 *
 * When both `action` and `summary` are present and differ, keep both: either
 * field can carry a distinct wait condition, and dropping one lets
 * blocker-resolution clear on a partial dependency (#2966 / #2967).
 * A lone `action` (or lone `summary`) still stands alone for display.
 */
export function pickNotifyNote(
    footer: { action?: string; summary?: string }
): string | null {
    const action = clampNotifyNote(footer.action)
    const summary = clampNotifyNote(footer.summary)
    if (action && summary && action !== summary) {
        return clampNotifyNote(`${action}\n${summary}`)
    }
    return action ?? summary
}
