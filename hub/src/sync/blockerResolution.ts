/**
 * Variant A blocker-resolution checker (#2966).
 *
 * Read-side only: parse existing notify prose, check live state, correct the
 * stale blocked self-report via the existing blocked-ack path. Does NOT
 * persist a durable blocker reference (that is Variant B / a schema change).
 * Does NOT auto-wake or resume the session.
 *
 * Hang off the existing inactivity tick (see SyncEngine.expireInactive) —
 * same piggyback pattern as keepalive-idle reconciliation
 * (`"Piggybacked on the inactivity tick; not a logical part of expireInactive"`).
 *
 * ## Known Variant A limitation — ack vs resolution collapse
 *
 * `acknowledgeSessionBlocked` means "a human has seen this and is handling
 * it." Auto-resolution means "the cited blocker no longer exists." Routing
 * both through the blocked-ack channel collapses those facts: afterwards you
 * cannot distinguish an operator's deliberate ack from a machine auto-clear
 * in structured fields alone. Variant A deliberately does not add a column
 * (read-side / no-schema constraint). Mitigation: every auto-clear reason
 * starts with the stable machine-readable prefix `auto-resolved:` so the two
 * cases stay recoverable by inspection and Variant B can migrate without
 * guessing. A proper typed distinction belongs on the structured blocker
 * reference (Variant B), not here.
 *
 * ## Enablement — peer always; GitHub behind existing opt-in
 *
 * The sweep itself defaults **on**. Explicit
 * `HAPI_BLOCKER_RESOLUTION=0|false|off` is a **kill switch** for the whole
 * feature (peer + GitHub), not how you opt into GitHub traffic.
 *
 * **Peer-session** clears run for everyone — internal lookup, no network.
 *
 * **GitHub** checks run only when hub setting `githubPrAwareness` is on
 * (tiann/hapi#1162 / settings UI — **default off**). That is the operator's
 * existing declaration that their work lives on GitHub; this feature reuses
 * it rather than minting a parallel switch. A stock hub therefore makes
 * **no** outbound GitHub requests.
 *
 * ## Clearance scope — complete match, single dependency
 *
 * Auto-clear requires a **complete match** of one explicitly stated GitHub
 * or peer dependency ({@link selectAutoClearableBlockerReferences}). Residual
 * prose beyond supported wait scaffolding is unverifiable by definition —
 * the sweep does not grow a phrase whitelist. Multi-dependency footers and
 * free-form sibling conditions keep the badge for operator ack.
 *
 * ## Auth boundary — anonymous item GET only (Variant A)
 *
 * Variant A uses **no GitHub credential at all**. A single unauthenticated
 * `GET /repos/{owner}/{repo}/issues/{n}` both establishes public visibility
 * and reads state atomically — there is no cached authorisation verdict that
 * can go stale (a private-during-TTL hole). Private and nonexistent items
 * both 404 anonymously, so the response is not an existence oracle either.
 * There is no `Authorization` header anywhere in this feature; authenticated
 * / private-item checks belong with a managed credential + namespace grant
 * (#2969), not here.
 *
 * A per-item cooldown ({@link BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS}) sits
 * beside the per-session one so one chatty footer cannot burn the hub's
 * anonymous budget across many distinct cites — without blocking a second
 * cite in the same repository on the same tick.
 *
 * ## Rate limit math (why the cooldown is load-bearing)
 *
 * The inactivity tick fires every 5s (`syncEngine` `setInterval(..., 5_000)`).
 * Unauthenticated GitHub REST is **60 requests/hour per IP** (shared with
 * anything else on the box). Defaults below keep opted-in traffic under that:
 *
 * - at most {@link BLOCKER_RESOLUTION_MAX_PER_TICK} GitHub GETs per 5s tick
 * - each session rechecked at most once per
 *   {@link BLOCKER_RESOLUTION_CHECK_INTERVAL_MS} (60 minutes) when GitHub
 *   checks are on — ~1N/hour; peer-only uses
 *   {@link BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS} (15 minutes)
 * - each distinct `owner/repo#n` re-spent at most once per
 *   {@link BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS} (15 minutes)
 * - on HTTP 403 / 429: fail closed for that ref AND set a global
 *   {@link BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS} (30 minutes)
 *
 * At 60m cadence the anonymous ceiling covers ~60 sessions comfortably. The
 * motivating census was 118 blocked — at that size each session is checked
 * roughly every two hours rather than hourly. For a symptom of "the blocker
 * cleared hours ago", that is adequate. Do not raise MAX_PER_TICK without
 * redoing the GitHub budget math. The 5,000/h authenticated path is
 * intentionally absent from V1.
 */

import {
    BLOCKED_ACK_REASON_MAX_CHARS,
    isBlockedNotifyStatus,
    isNonBlockingNotifyStatus,
    normalizeNotifyStatus,
    notifyBlockerKey,
    SESSION_LIFECYCLE_ARCHIVED
} from '@hapi/protocol'
import type { ExternalRef, Session } from '@hapi/protocol/types'
import {
    blockerReferenceKey,
    canonicalizeBlockerProbeText,
    collectBlockerProbeText,
    isClippedNotifyNote,
    parseBlockerReferences,
    selectAutoClearableBlockerReferences,
    type BlockerReference,
    type GithubBlockerReference,
    type SessionBlockerReference,
    type UnresolvedBlockerReference
} from './blockerReference'
import { evidenceNotAfter } from '../store/turns'

/**
 * Per-session cooldown when GitHub checks are enabled (githubPrAwareness on).
 * 60 minutes — anonymous 60/h IP budget → ~1N checks/hour. In-memory only.
 */
export const BLOCKER_RESOLUTION_CHECK_INTERVAL_MS = 60 * 60 * 1000

/**
 * Per-session cooldown for the peer-only path (githubPrAwareness off). No
 * network; 15 minutes is fine.
 */
export const BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS = 15 * 60 * 1000

/**
 * Cap anonymous GitHub GETs per 5s inactivity tick (not sessions — one footer
 * can cite several repos).
 */
export const BLOCKER_RESOLUTION_MAX_PER_TICK = 2

/**
 * Max GitHub cites Variant A will auto-clear in one footer. Approach scope
 * is a **single** explicitly stated dependency with a complete scaffolding
 * match; multi-cite waits keep the badge and do not spend GETs.
 */
export const BLOCKER_RESOLUTION_MAX_GITHUB_REFS = 1

/**
 * Global backoff after GitHub 403 / 429. Fail closed for the triggering ref;
 * skip further GitHub GETs until this window elapses.
 */
export const BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS = 30 * 60 * 1000

/**
 * Per-item cooldown between anonymous issue GETs (`owner/repo#n`). Bounds
 * enumeration without preventing two cites in the same repository from both
 * receiving a check under the shared request budget.
 */
export const BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS = 15 * 60 * 1000

/**
 * How long a cached GitHub closure may be reused across deferred ticks before
 * it must be revalidated. Stale closures must not clear a badge after reopen.
 */
export const BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS = 5 * 60 * 1000

/** Abort anonymous GitHub GETs (headers + body) so a stall cannot block peers. */
export const BLOCKER_RESOLUTION_GITHUB_TIMEOUT_MS = 8_000

/**
 * Max hub-arrival lag after a peer footer's author stamp for the ingest to
 * count as live. Larger gaps are the replay signature (fresh `received_at` on
 * an older transcript row) — keep the badge rather than trust runner clocks.
 */
export const BLOCKER_RESOLUTION_PEER_LIVE_INGEST_MAX_LAG_MS = 60_000

/**
 * Max sessions that run transcript recovery in one sweep before yielding.
 * Remaining candidates stay eligible on the next inactivity tick.
 */
export const BLOCKER_RESOLUTION_MAX_PROBE_RECOVERIES_PER_SWEEP = 8

/** @deprecated Use {@link BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS}. */
export const BLOCKER_RESOLUTION_REPO_COOLDOWN_MS = BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS

/**
 * Stable machine-readable prefix on `blocked_ack_reason` for hub auto-clears.
 * Operator-typed reasons must not use this prefix. Variant B can grep it.
 */
export const AUTO_RESOLVED_REASON_PREFIX = 'auto-resolved:'

/**
 * ## Completion evidence rule (Variant A)
 *
 * Only completion-shaped evidence closes a dependency loop. Every other
 * observed state stays open. This is an **allowlist** — never a denylist of
 * "statuses that mean not done", which silently admits every synonym nobody
 * thought of (`running`, `CLOSED`≠merged, operator ack of a still-blocked
 * peer, …).
 *
 * Status mapping ({@link isCompletionNotifyStatus},
 * {@link resolveGithubBlocker}, {@link resolveSessionBlocker}) consults this
 * rule. Call sites must not invent parallel "looks settled" shortcuts.
 */
export const COMPLETION_NOTIFY_STATUSES = [
    'done',
    'completed',
    'complete',
    'success',
    'ok'
] as const

const COMPLETION_NOTIFY_STATUS_SET = new Set<string>(COMPLETION_NOTIFY_STATUSES)

/**
 * Footers that explicitly require operator input. Auto-clearing on a
 * cited GitHub/peer dependency would drop the badge while the human action
 * remains. Includes CLI fallbacks (`needs_input`, `blocked_on_operator`).
 */
const OPERATOR_ACTION_NOTIFY_STATUSES = new Set([
    'needs_decision',
    'needs_review',
    'awaiting_review',
    'needs_input',
    'blocked_on_operator'
])

/** Allowlist: notify status that means the awaited work finished. */
export function isCompletionNotifyStatus(status: string | null | undefined): boolean {
    return COMPLETION_NOTIFY_STATUS_SET.has(normalizeNotifyStatus(status))
}

export type BlockerResolutionVerdict = 'resolved' | 'open' | 'unknown'

export type GithubIssueState = {
    state: string
    pull_request?: {
        merged_at?: string | null
        [key: string]: unknown
    } | null
}

export type GithubIssueFetchResult =
    | { kind: 'ok'; state: GithubIssueState }
    | { kind: 'miss' }
    | { kind: 'rate_limited' }
    /**
     * Lookup skipped for now. Optional {@link retryAfter} is a hub epoch ms
     * deadline (item cooldown / global backoff) so the sweep can defer
     * transcript recovery until a retry can actually proceed.
     */
    | { kind: 'deferred'; retryAfter?: number }

export type CachedGithubVerdict = {
    verdict: BlockerResolutionVerdict
    /** Epoch ms when this observation was taken from the network. */
    observedAt: number
    /**
     * True when `pull_request.merged_at` was observed. Merged PRs cannot
     * reopen, so durable evidence may be reused across deferred ticks.
     * Closed-without-merge (and plain issues) can reopen — those must be
     * revalidated before a clearance is applied.
     */
    durable?: boolean
}

/** Short-lived per-footer GitHub verdict retained across deferred ticks. */
export type GithubVerdictCacheEntry = {
    observedKey: string
    note: string | null
    /** itemKey → timestamped verdict from a prior successful GET this footer. */
    byItem: Map<string, CachedGithubVerdict>
    updatedAt: number
}

export type BlockerResolutionDeps = {
    /**
     * Live GitHub issues GET (works for PRs too). Production fetcher is
     * anonymous-only; injected stubs stand in for that path. Not called when
     * {@link githubChecksEnabled} is false.
     */
    fetchGithubIssue: (ref: GithubBlockerReference) => Promise<GithubIssueFetchResult>
    /**
     * Look up a peer session by id **and namespace**. Signature requires the
     * namespace so call sites cannot wire an unscoped hub-wide lookup (confused
     * deputy: prose-named peer id + privileged read → ack disclosure).
     */
    getSession: (sessionId: string, namespace: string) => Session | null | undefined
    /**
     * When false, GitHub refs resolve as `unknown` with **no** network
     * (hub `githubPrAwareness` off — default). Peer refs still resolve.
     * Defaults to true so unit tests that inject a fetcher exercise the
     * GitHub path without plumbing the setting.
     */
    githubChecksEnabled?: boolean
    now?: number
    /**
     * Optional short-lived GitHub verdicts for this session's current footer.
     * Lets a multi-ref evaluate resume after a per-tick budget deferral without
     * re-spending item cooldown on already-resolved cites.
     */
    githubVerdictCache?: GithubVerdictCacheEntry | null
    /** Persist / clear the per-session partial cache after evaluate. */
    setGithubVerdictCache?: (entry: GithubVerdictCacheEntry | null) => void
    /**
     * Hub-observed arrival time of a session's current notify footer
     * (`last_notify_received_at`). Used for cross-session peer ordering so
     * runner clock skew cannot clear a wait with a stale peer `done`.
     * When provided, peer clearance requires comparable hub times.
     *
     * NULL means "notify exists, arrival unknown" (pre-column footer or merge
     * copy) — fail closed, unlike sessionCache merge which falls back to
     * author `at` because its failure mode is loud. Silent false-clear here
     * would reopen runner-clock skew.
     */
    getNotifyHubObservedAt?: (sessionId: string, namespace: string) => number | null | undefined
    /**
     * Recover probe text from the original footer fields (action + summary)
     * on the transcript message that matches the current notify. When this
     * hook is provided, a null/empty result fail-closes (keep the badge) —
     * the stored display note alone cannot establish the complete wait after
     * an upgrade from action-preferred notes (#2967 Approach).
     *
     * When omitted, unit tests fall back to `notify.note`.
     */
    getFooterProbeText?: (session: Session) => string | null | undefined
    /**
     * Recover a peer's original completion footer (action/summary). When
     * wired, a non-empty action on `done` keeps waiters blocked — follow-up
     * remains per the session-summary contract.
     */
    getPeerCompletionFooter?: (
        peer: Session
    ) => { action?: string | null; summary?: string | null } | null | undefined
    /**
     * Hub evidence a peer turn could have produced the completion relative to
     * this wait (see {@link sessionHadProvenanceTurnForCompletion}).
     */
    peerHadProvenanceTurn?: (
        sessionId: string,
        namespace: string,
        waitHubAt: number,
        completionHubAt: number,
        completionAuthorAt: number
    ) => boolean
}

export function githubRepoKey(owner: string, repo: string): string {
    return `${owner.toLowerCase()}/${repo.toLowerCase()}`
}

export function githubItemKey(owner: string, repo: string, number: number): string {
    return `${githubRepoKey(owner, repo)}#${number}`
}

export type BlockerClearance = {
    sessionId: string
    reason: string
    observedAt: number
    observedKey: string
    /** Footer status at evaluate time — same-`at` replacements must not inherit. */
    observedStatus: string
    /** Footer note at evaluate time. */
    observedNote: string | null
    /**
     * Hub notify revision (`session.notifyUpdatedAt`) when known. Same author
     * `at` can replace status/note; revision catches that.
     */
    observedNotifyUpdatedAt: number | null
    refs: BlockerReference[]
}

function isNotifyAlreadyAcked(session: Session): boolean {
    const notify = session.lastNotify
    if (!notify || !isBlockedNotifyStatus(notify.status)) return true
    const ack = session.blockedAck
    if (!ack) return false
    const key = notifyBlockerKey(notify.at)
    if (ack.keys && ack.keys.length > 0) return ack.keys.includes(key)
    return notify.at <= ack.at
}

/**
 * True while this session still carries the exact blocking footer a clearance
 * was computed against. Re-check immediately before ack so a session that
 * moved on (new footer, done, already acked) never gets a stale auto-ack.
 *
 * Matches status + note + optional notify revision so a same-`at` replacement
 * (`needs_decision` overwriting `blocked`) cannot inherit an in-flight clear.
 */
export type SessionStillHasBlockerOptions = {
    getFooterProbeText?: (session: Session) => string | null | undefined
}

export function sessionStillHasBlocker(
    session: Session | null | undefined,
    clearance: Pick<
        BlockerClearance,
        'observedKey' | 'observedStatus' | 'observedNote' | 'observedNotifyUpdatedAt' | 'refs'
    >,
    options: SessionStillHasBlockerOptions = {}
): boolean {
    if (!session) return false
    const notify = session.lastNotify
    if (!notify || !isBlockedNotifyStatus(notify.status)) return false
    if (notifyBlockerKey(notify.at) !== clearance.observedKey) return false
    if (normalizeNotifyStatus(notify.status) !== normalizeNotifyStatus(clearance.observedStatus)) {
        return false
    }
    if ((notify.note ?? null) !== (clearance.observedNote ?? null)) return false
    const liveRev = (session as Session & { notifyUpdatedAt?: number | null }).notifyUpdatedAt
    if (
        clearance.observedNotifyUpdatedAt != null
        && liveRev != null
        && liveRev !== clearance.observedNotifyUpdatedAt
    ) {
        return false
    }
    if (clearance.refs && !clearanceRefsStillMatch(session, clearance, options)) return false
    if (isNotifyAlreadyAcked(session)) return false
    return true
}

/**
 * Failure statuses are blocking in the list but must not auto-clear when a
 * cited dependency resolves — the run still failed / errored.
 */
const FAILURE_NOTIFY_STATUSES = new Set(['failed', 'error'])

/**
 * Statuses eligible for hub auto-clear. Excludes operator-action statuses
 * where a contextual link must not dismiss the decision/review ask, and
 * failure statuses where a dependency resolving is not a successful wait.
 */
export function isAutoClearableBlockedStatus(status: string | null | undefined): boolean {
    if (!isBlockedNotifyStatus(status)) return false
    const normalized = normalizeNotifyStatus(status)
    if (OPERATOR_ACTION_NOTIFY_STATUSES.has(normalized)) return false
    if (FAILURE_NOTIFY_STATUSES.has(normalized)) return false
    return true
}

/**
 * Sessions whose stored notify footer still looks blocked to the list.
 * Skips already-acked footers, operator-action statuses, and anything without
 * a blocking status.
 */
export function listBlockerResolutionCandidates(
    sessions: readonly Session[]
): Session[] {
    return sessions.filter((session) => {
        const notify = session.lastNotify
        if (!notify) return false
        if (!isAutoClearableBlockedStatus(notify.status)) return false
        if (isNotifyAlreadyAcked(session)) return false
        return true
    })
}

function pullRequestMergedAt(state: GithubIssueState): string | null {
    const pr = state.pull_request
    if (!pr || typeof pr !== 'object') return null
    const mergedAt = pr.merged_at
    return typeof mergedAt === 'string' && mergedAt.trim().length > 0
        ? mergedAt
        : null
}

/**
 * @param requiresMerge When the footer stated a merge condition, closed-
 * unmerged must stay blocked. Merge evidence is `pull_request.merged_at`
 * from the anonymous issues GET (no second request).
 */
export function resolveGithubBlocker(
    state: GithubIssueState | null,
    options: { requiresMerge?: boolean; requiresPullRequest?: boolean } = {}
): BlockerResolutionVerdict {
    if (!state || typeof state.state !== 'string') return 'unknown'
    const normalized = state.state.trim().toLowerCase()
    if (normalized === 'open') return 'open'
    if (normalized !== 'closed') return 'unknown'
    // Explicit PR waits need pull_request metadata — a closed ordinary issue
    // must not clear "Waiting on PR …".
    if (
        (options.requiresPullRequest || options.requiresMerge)
        && (state.pull_request == null || typeof state.pull_request !== 'object')
    ) {
        return 'open'
    }
    if (options.requiresMerge) {
        // Affirmative merge only — closed-unmerged and missing PR metadata
        // both fail closed (keep the footer).
        return pullRequestMergedAt(state) ? 'resolved' : 'open'
    }
    return 'resolved'
}

export type ResolveSessionBlockerOptions = {
    /**
     * Author time of the waiting session's footer. Used only when hub-observed
     * ordering is unavailable (tests / peers without store timestamps). A peer
     * `done` that predates this wait is not evidence for *this* dependency.
     */
    waitedSinceAt?: number
    /**
     * When true, compare {@link waitedSinceHubAt} vs {@link peerCompletionHubAt}
     * instead of author clocks. Missing either side → `unknown` (preserve badge).
     */
    hubObservedOrdering?: boolean
    /** Hub arrival of the waiting session's footer. */
    waitedSinceHubAt?: number | null
    /** Hub arrival of the peer's current completion footer. */
    peerCompletionHubAt?: number | null
    /**
     * Hub evidence the peer was active at/after the wait (see
     * {@link peerCompletionClearsWait}). Required under hub ordering.
     */
    liveTurnAfterWait?: boolean
    /**
     * Recover the peer's original completion footer. When wired: null → keep
     * badge; non-empty `action` means follow-up remains (contract: done +
     * action when follow-up remains) → keep badge.
     */
    getPeerCompletionFooter?: (
        peer: Session
    ) => { action?: string | null; summary?: string | null } | null | undefined
}

/**
 * Single owning check: does this peer completion clear *this* wait?
 *
 * **Bounded and stated heuristic — not an exact happens-before.** Under hub
 * ordering it combines write-order bounds (hub arrival, author non-predating,
 * live-ingest lag cap) with work-provenance evidence
 * ({@link liveTurnAfterWait}: confirmed peer execution that could have
 * produced this completion relative to the wait — not reconnect `activeAt`,
 * not an undelivered `hub_prompt`, and not a turn that only starts after the
 * completion was ingested). Evidence must bind to the subject completion, not
 * merely to "some activity after the wait." Timestamps alone never prove
 * provenance; clock-skew cases may still exist. Fail closed (`open` /
 * `unknown`) when evidence is missing — never treat `resolved` as proof that
 * the done belongs to work after this wait.
 */
export function peerCompletionClearsWait(input: {
    completionAuthorAt: number
    waitedSinceAt?: number
    hubObservedOrdering?: boolean
    waitedSinceHubAt?: number | null
    peerCompletionHubAt?: number | null
    /**
     * Hub evidence a peer turn could have produced this completion for this
     * wait — not reconnect `activeAt`, and not a turn that starts only after
     * the completion arrival. Required under hub ordering.
     */
    liveTurnAfterWait?: boolean
}): BlockerResolutionVerdict {
    if (input.hubObservedOrdering) {
        const waitHub = input.waitedSinceHubAt
        const peerHub = input.peerCompletionHubAt
        if (waitHub == null || peerHub == null) return 'unknown'
        if (peerHub < waitHub) return 'open'
        if (
            input.waitedSinceAt != null
            && input.completionAuthorAt < input.waitedSinceAt
        ) {
            return 'open'
        }
        if (peerHub - input.completionAuthorAt > BLOCKER_RESOLUTION_PEER_LIVE_INGEST_MAX_LAG_MS) {
            return 'open'
        }
        // Timestamps alone are not enough — require live-turn evidence.
        if (input.liveTurnAfterWait !== true) return 'open'
        return 'resolved'
    }
    if (
        input.waitedSinceAt != null
        && input.completionAuthorAt < input.waitedSinceAt
    ) {
        return 'open'
    }
    return 'resolved'
}

/**
 * Peer dependency cleared?
 *
 * Consults {@link peerCompletionClearsWait} — one owning evidence check for
 * "this completion belongs to work after this wait", not session-level done.
 * Archiving mid-work is **not** completion. Operator acknowledgement of the
 * peer's badge is also not completion. Missing / unrecognized → `unknown`.
 */
export function resolveSessionBlocker(
    peer: Session | null | undefined,
    options: ResolveSessionBlockerOptions = {}
): BlockerResolutionVerdict {
    if (!peer) return 'unknown'
    const notify = peer.lastNotify
    if (notify && isCompletionNotifyStatus(notify.status)) {
        // done + action means follow-up remains (session-summary contract).
        if (options.getPeerCompletionFooter) {
            const footer = options.getPeerCompletionFooter(peer)
            if (footer == null) return 'unknown'
            if (typeof footer.action === 'string' && footer.action.trim().length > 0) {
                return 'open'
            }
        }
        return peerCompletionClearsWait({
            completionAuthorAt: notify.at,
            waitedSinceAt: options.waitedSinceAt,
            hubObservedOrdering: options.hubObservedOrdering,
            waitedSinceHubAt: options.waitedSinceHubAt,
            peerCompletionHubAt: options.peerCompletionHubAt,
            liveTurnAfterWait: options.liveTurnAfterWait
        })
    }
    if (peer.metadata?.lifecycleState === SESSION_LIFECYCLE_ARCHIVED) {
        // Archived without a completion footer — work may have been abandoned.
        return 'open'
    }
    if (!notify) return 'unknown'
    if (isNonBlockingNotifyStatus(notify.status)) {
        // Still working (running / in_progress / …) — not completion evidence.
        return 'open'
    }
    if (isBlockedNotifyStatus(notify.status)) {
        // Ack alone is not completion-shaped evidence.
        return 'open'
    }
    return 'unknown'
}

export async function checkBlockerReference(
    ref: BlockerReference,
    deps: BlockerResolutionDeps,
    /**
     * Namespace of the blocked session under evaluation. Peer lookups are
     * scoped to this namespace — never hub-wide.
     */
    namespace: string,
    options: ResolveSessionBlockerOptions = {}
): Promise<BlockerResolutionVerdict> {
    if (ref.kind === 'unresolved') return 'unknown'
    if (ref.kind === 'github') {
        if (deps.githubChecksEnabled === false) return 'unknown'
        try {
            const result = await deps.fetchGithubIssue(ref)
            if (
                result.kind === 'rate_limited'
                || result.kind === 'miss'
                || result.kind === 'deferred'
            ) {
                return 'unknown'
            }
            return resolveGithubBlocker(result.state, {
                requiresMerge: ref.requiresMerge === true,
                requiresPullRequest: ref.requiresPullRequest === true
            })
        } catch {
            return 'unknown'
        }
    }
    const peer = deps.getSession(ref.sessionId, namespace)
    const peerOptions: ResolveSessionBlockerOptions = {
        ...options,
        getPeerCompletionFooter: deps.getPeerCompletionFooter
    }
    if (deps.getNotifyHubObservedAt) {
        peerOptions.hubObservedOrdering = true
        peerOptions.peerCompletionHubAt =
            deps.getNotifyHubObservedAt(ref.sessionId, namespace) ?? null
        if (peerOptions.waitedSinceHubAt === undefined) {
            // Caller should pass the waiter's hub time; fall closed if missing.
            peerOptions.waitedSinceHubAt = null
        }
        // Live-turn evidence: a turn that could have produced this completion
        // for this wait — not reconnect activeAt, and not a turn that starts
        // only after the completion was ingested (queued prompt after replay).
        if (peerOptions.liveTurnAfterWait === undefined) {
            const waitHub = peerOptions.waitedSinceHubAt
            const completionHub = peerOptions.peerCompletionHubAt
            const completionAuthorAt = peer?.lastNotify?.at
            if (
                waitHub == null
                || completionHub == null
                || typeof completionAuthorAt !== 'number'
            ) {
                peerOptions.liveTurnAfterWait = false
            } else {
                const peerExt = peer as Session & {
                    activeTurnStartedAt?: number | null
                    thinkingConfirmedAt?: number | null
                } | null | undefined
                const openTurnAt = peerExt?.activeTurnStartedAt
                const confirmedAt = peerExt?.thinkingConfirmedAt
                // Open-turn path only while the peer is idle: a still-thinking
                // peer can host a later turn whose hub timestamps look fine
                // against a fast-runner delayed done (#2967). Timestamps alone
                // do not link that footer to this turn — fail closed.
                // Bounds go through evidenceNotAfter (single owner for the
                // "evidence must not postdate subject" invariant).
                const openTurnOk =
                    peer?.thinking === false
                    && peer?.thinkingConfirmed === true
                    && typeof openTurnAt === 'number'
                    && evidenceNotAfter(openTurnAt, completionHub)
                    && evidenceNotAfter(openTurnAt, completionAuthorAt)
                    && typeof confirmedAt === 'number'
                    && evidenceNotAfter(confirmedAt, completionHub)
                    && evidenceNotAfter(confirmedAt, completionAuthorAt)
                const recordedOk =
                    deps.peerHadProvenanceTurn?.(
                        ref.sessionId,
                        namespace,
                        waitHub,
                        completionHub,
                        completionAuthorAt
                    ) === true
                peerOptions.liveTurnAfterWait = openTurnOk || recordedOk
            }
        }
    }
    return resolveSessionBlocker(peer, peerOptions)
}

/**
 * Resolve the prose the evaluator should parse for wait conditions.
 * Prefer transcript-recovered action+summary when the hook is wired;
 * otherwise the stored display note (unit-test fallback).
 */
export function resolveBlockerProbeText(
    session: Session,
    options: {
        getFooterProbeText?: (session: Session) => string | null | undefined
        /** When the recovery hook is absent, fall back to this note. */
        fallbackNote?: string | null
    } = {}
): string | null {
    if (options.getFooterProbeText) {
        const recovered = options.getFooterProbeText(session)
        if (recovered == null) return null
        const canonical = canonicalizeBlockerProbeText(recovered)
        return canonical.length > 0 ? canonical : null
    }
    const fallback = canonicalizeBlockerProbeText(
        collectBlockerProbeText([options.fallbackNote ?? session.lastNotify?.note])
    )
    return fallback.length > 0 ? fallback : null
}

/**
 * True when re-parsing the live footer + metadata yields the same reference
 * set the clearance was computed against. Catches linked-PR swaps that leave
 * `notifyUpdatedAt` / note unchanged while changing bare-`#N` qualification.
 */
export function clearanceRefsStillMatch(
    session: Session,
    clearance: Pick<BlockerClearance, 'refs'>,
    options: SessionStillHasBlockerOptions = {}
): boolean {
    const notify = session.lastNotify
    if (!notify) return false
    const text = resolveBlockerProbeText(session, {
        getFooterProbeText: options.getFooterProbeText,
        fallbackNote: notify.note
    })
    if (text == null) return false
    const current = selectAutoClearableBlockerReferences(text, {
        externalRefs: session.metadata?.externalRefs as ExternalRef[] | null | undefined,
        selfSessionId: session.id
    })
    const expected = clearance.refs.map((ref) => blockerReferenceKey(ref)).sort()
    const actual = current.map((ref) => blockerReferenceKey(ref)).sort()
    if (expected.length !== actual.length) return false
    return expected.every((key, index) => key === actual[index])
}

function formatRef(ref: BlockerReference): string {
    if (ref.kind === 'github') {
        return `${ref.owner}/${ref.repo}#${ref.number}`
    }
    if (ref.kind === 'unresolved') {
        return `unresolved:#${ref.number}`
    }
    return `session:${ref.sessionId}`
}

function cachedVerdictStillFresh(
    cached: CachedGithubVerdict,
    now: number,
    ttlMs: number
): boolean {
    return now - cached.observedAt < ttlMs
}

function clampReason(reason: string): string {
    if (reason.length <= BLOCKED_ACK_REASON_MAX_CHARS) return reason
    return `${reason.slice(0, BLOCKED_ACK_REASON_MAX_CHARS - 1)}…`
}

/**
 * Build the blocked-ack reason for a hub auto-clear.
 * Always starts with {@link AUTO_RESOLVED_REASON_PREFIX}.
 */
export function buildAutoResolvedReason(refs: readonly BlockerReference[]): string {
    const labels = refs.map((ref) => formatRef(ref)).join(',')
    return clampReason(
        `${AUTO_RESOLVED_REASON_PREFIX}${labels}: status corrected, session not resumed`
    )
}

export type EvaluateBlockedSessionResult = {
    clearance: BlockerClearance | null
    /** True when a GitHub lookup was deferred (budget / cooldown) — do not stamp session cooldown. */
    deferred: boolean
    /**
     * Hub epoch ms until a deferred GitHub lookup can usefully retry.
     * Sweep stores this on {@link BlockerResolutionSweepState.githubRetryAfter}
     * so transcript recovery does not re-run every inactivity tick.
     */
    retryAfter?: number
}

/**
 * Evaluate one blocked session. Returns a clearance only when every parsed
 * reference is confidently resolved. Zero refs / any open / any unknown → null
 * (leave the status alone).
 */
export async function evaluateBlockedSession(
    session: Session,
    deps: BlockerResolutionDeps
): Promise<BlockerClearance | null> {
    const result = await evaluateBlockedSessionDetailed(session, deps)
    return result.clearance
}

function notifyRevisionOf(session: Session): number | null {
    const rev = (session as Session & { notifyUpdatedAt?: number | null }).notifyUpdatedAt
    return typeof rev === 'number' ? rev : null
}

function clearanceSnapshot(session: Session, notify: NonNullable<Session['lastNotify']>) {
    return {
        observedAt: notify.at,
        observedKey: notifyBlockerKey(notify.at),
        observedStatus: notify.status,
        observedNote: notify.note ?? null,
        observedNotifyUpdatedAt: notifyRevisionOf(session)
    }
}

/**
 * Same as {@link evaluateBlockedSession}, plus whether any GitHub lookup was
 * deferred so the sweep can skip the per-session cooldown stamp.
 */
export async function evaluateBlockedSessionDetailed(
    session: Session,
    deps: BlockerResolutionDeps
): Promise<EvaluateBlockedSessionResult> {
    const notify = session.lastNotify
    if (!notify || !isAutoClearableBlockedStatus(notify.status)) {
        deps.setGithubVerdictCache?.(null)
        return { clearance: null, deferred: false }
    }
    if (isNotifyAlreadyAcked(session)) {
        deps.setGithubVerdictCache?.(null)
        return { clearance: null, deferred: false }
    }

    // Prefer original action+summary from the matching transcript footer.
    // When that recovery hook is wired and returns null, keep the badge —
    // the stored display note alone cannot establish the complete wait.
    const text = resolveBlockerProbeText(session, {
        getFooterProbeText: deps.getFooterProbeText,
        fallbackNote: notify.note
    })
    if (text == null) {
        deps.setGithubVerdictCache?.(null)
        return { clearance: null, deferred: false }
    }
    // Truncated display notes can invent the wrong `#N` after an ellipsis cut.
    // Only apply when we fell back to the stored note (no recovery hook).
    if (!deps.getFooterProbeText && isClippedNotifyNote(notify.note)) {
        deps.setGithubVerdictCache?.(null)
        return { clearance: null, deferred: false }
    }

    // Complete-match single dependency only — unrecognised residual prose
    // is unverifiable by definition (not a phrase-whitelist gap).
    const refs = selectAutoClearableBlockerReferences(text, {
        externalRefs: session.metadata?.externalRefs as ExternalRef[] | null | undefined,
        selfSessionId: session.id
    })
    if (refs.length === 0) {
        deps.setGithubVerdictCache?.(null)
        return { clearance: null, deferred: false }
    }

    // Belt-and-suspenders with the single-dep selector above.
    const githubRefCount = refs.filter((ref) => ref.kind === 'github').length
    if (
        deps.githubChecksEnabled !== false
        && githubRefCount > BLOCKER_RESOLUTION_MAX_GITHUB_REFS
    ) {
        deps.setGithubVerdictCache?.(null)
        return { clearance: null, deferred: false }
    }

    const observedKey = notifyBlockerKey(notify.at)
    const cache = deps.githubVerdictCache
        && deps.githubVerdictCache.observedKey === observedKey
        && deps.githubVerdictCache.note === (notify.note ?? null)
        ? deps.githubVerdictCache
        : null
    const byItem = new Map<string, CachedGithubVerdict>(cache?.byItem ?? [])

    const verdicts: Array<{
        ref: BlockerReference
        verdict: BlockerResolutionVerdict
        /** Reopenable cache hit — must revalidate before clearance. */
        needsRevalidation?: boolean
        durable?: boolean
    }> = []
    const now = deps.now ?? Date.now()
    const cacheTtl = BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS
    const waitedSinceHubAt = deps.getNotifyHubObservedAt
        ? (deps.getNotifyHubObservedAt(session.id, session.namespace) ?? null)
        : undefined

    for (const ref of refs) {
        if (ref.kind === 'unresolved') {
            deps.setGithubVerdictCache?.(null)
            return { clearance: null, deferred: false }
        }
        if (ref.kind === 'github' && deps.githubChecksEnabled !== false) {
            const itemKey = githubItemKey(ref.owner, ref.repo, ref.number)
            const cached = byItem.get(itemKey)
            if (cached && cachedVerdictStillFresh(cached, now, cacheTtl)) {
                if (cached.verdict === 'resolved' && cached.durable) {
                    // Durable merge evidence — safe to reuse across ticks.
                    verdicts.push({ ref, verdict: 'resolved', durable: true })
                    continue
                }
                if (cached.verdict === 'resolved' && !cached.durable) {
                    // Reopenable closure: keep progress across deferred ticks,
                    // but mark for mandatory revalidation before clearance.
                    verdicts.push({
                        ref,
                        verdict: 'resolved',
                        needsRevalidation: true,
                        durable: false
                    })
                    continue
                }
                deps.setGithubVerdictCache?.(null)
                return { clearance: null, deferred: false }
            }
            // Expired or missing — (re)validate from the network.

            const result = await deps.fetchGithubIssue(ref)
            if (result.kind === 'deferred') {
                deps.setGithubVerdictCache?.({
                    observedKey,
                    note: notify.note ?? null,
                    byItem,
                    updatedAt: now
                })
                return {
                    clearance: null,
                    deferred: true,
                    retryAfter: result.retryAfter
                }
            }
            if (result.kind === 'rate_limited' || result.kind === 'miss') {
                deps.setGithubVerdictCache?.(null)
                return { clearance: null, deferred: false }
            }
            const durable = Boolean(pullRequestMergedAt(result.state))
            const verdict = resolveGithubBlocker(result.state, {
                requiresMerge: ref.requiresMerge === true,
                requiresPullRequest: ref.requiresPullRequest === true
            })
            byItem.set(itemKey, { verdict, observedAt: now, durable })
            verdicts.push({ ref, verdict, durable })
            if (verdict !== 'resolved') {
                deps.setGithubVerdictCache?.(null)
                return { clearance: null, deferred: false }
            }
            continue
        }
        const verdict = await checkBlockerReference(ref, deps, session.namespace, {
            waitedSinceAt: notify.at,
            waitedSinceHubAt,
            getPeerCompletionFooter: deps.getPeerCompletionFooter
        })
        verdicts.push({ ref, verdict })
        if (verdict !== 'resolved') {
            deps.setGithubVerdictCache?.(null)
            return { clearance: null, deferred: false }
        }
    }

    // Before clearing: revalidate every reopenable cached closure. Durable
    // merge evidence may stand. If the budget cannot support revalidation,
    // leave the badge (defer) rather than acknowledge on stale evidence.
    for (let i = 0; i < verdicts.length; i++) {
        const entry = verdicts[i]!
        if (!entry.needsRevalidation || entry.ref.kind !== 'github') continue
        const ref = entry.ref
        const itemKey = githubItemKey(ref.owner, ref.repo, ref.number)
        const result = await deps.fetchGithubIssue(ref)
        if (result.kind === 'deferred') {
            deps.setGithubVerdictCache?.({
                observedKey,
                note: notify.note ?? null,
                byItem,
                updatedAt: now
            })
            return {
                clearance: null,
                deferred: true,
                retryAfter: result.retryAfter
            }
        }
        if (result.kind === 'rate_limited' || result.kind === 'miss') {
            deps.setGithubVerdictCache?.(null)
            return { clearance: null, deferred: false }
        }
        const durable = Boolean(pullRequestMergedAt(result.state))
        const verdict = resolveGithubBlocker(result.state, {
            requiresMerge: ref.requiresMerge === true,
            requiresPullRequest: ref.requiresPullRequest === true
        })
        byItem.set(itemKey, { verdict, observedAt: now, durable })
        if (verdict !== 'resolved') {
            deps.setGithubVerdictCache?.(null)
            return { clearance: null, deferred: false }
        }
        verdicts[i] = { ref, verdict, durable }
    }

    deps.setGithubVerdictCache?.(null)
    return {
        clearance: {
            sessionId: session.id,
            reason: buildAutoResolvedReason(verdicts.map(({ ref }) => ref)),
            ...clearanceSnapshot(session, notify),
            refs: verdicts.map(({ ref }) => ref)
        },
        deferred: false
    }
}

export type DefaultGithubFetchOptions = {
    fetchImpl?: typeof fetch
    /** Called when GitHub returns 403 or 429 so the sweep can back off globally. */
    onRateLimited?: () => void
    /** Shared with sweep state — last network spend per `owner/repo#n`. */
    itemLastNetworkAt?: Map<string, number>
    /**
     * @deprecated Prefer {@link itemLastNetworkAt}. Accepted for call-site
     * compatibility; same map semantics (now keyed by item).
     */
    repoLastNetworkAt?: Map<string, number>
    now?: () => number
    itemCooldownMs?: number
    /** @deprecated Prefer {@link itemCooldownMs}. */
    repoCooldownMs?: number
    /** Request timeout covering headers + body (default {@link BLOCKER_RESOLUTION_GITHUB_TIMEOUT_MS}). */
    timeoutMs?: number
    /**
     * Optional shared tick budget. Called immediately before each outbound
     * GET; return false to defer without spending.
     */
    tryConsumeGithubRequest?: () => boolean
    /**
     * Same-sweep shared responses so N waiters on one PR charge once and all
     * see the fresh result (not deferred by item cooldown mid-sweep).
     */
    getSharedItemResult?: (itemKey: string) => GithubIssueFetchResult | undefined
    setSharedItemResult?: (itemKey: string, result: GithubIssueFetchResult) => void
}

const ANONYMOUS_GITHUB_HEADERS: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'hapi-hub-blocker-resolution'
}

/**
 * Default github.com issues GET. Works for PRs (Issues API returns them with
 * `pull_request` set, including `merged_at` when merged).
 *
 * **Always anonymous** — visibility and state in one request. No credential,
 * no Authorization header, no separate publicness cache (Variant A).
 *
 * 403 / 429 → `rate_limited` (fail closed + caller backs off).
 * 404 / any other non-OK / parse failure → `miss` (private-or-absent and
 * nonexistent are indistinguishable anonymously — no oracle).
 * Tick-budget / per-item cooldown → `deferred` (retry without session stamp).
 */
export function createGithubIssueFetcher(
    options: DefaultGithubFetchOptions = {}
): (ref: GithubBlockerReference) => Promise<GithubIssueFetchResult> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const itemLastNetworkAt = options.itemLastNetworkAt
        ?? options.repoLastNetworkAt
        ?? new Map<string, number>()
    const itemCooldownMs = options.itemCooldownMs
        ?? options.repoCooldownMs
        ?? BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS
    const timeoutMs = options.timeoutMs ?? BLOCKER_RESOLUTION_GITHUB_TIMEOUT_MS
    const nowFn = options.now ?? Date.now

    return async (ref) => {
        if (ref.host !== 'github.com') return { kind: 'miss' }

        const itemKey = githubItemKey(ref.owner, ref.repo, ref.number)
        const shared = options.getSharedItemResult?.(itemKey)
        if (shared) return shared

        const now = nowFn()
        const lastNetwork = itemLastNetworkAt.get(itemKey) ?? 0
        if (now - lastNetwork < itemCooldownMs) {
            return { kind: 'deferred', retryAfter: lastNetwork + itemCooldownMs }
        }

        if (options.tryConsumeGithubRequest && !options.tryConsumeGithubRequest()) {
            return { kind: 'deferred' }
        }

        const url =
            `https://api.github.com/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/issues/${ref.number}`
        let response: Response
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        try {
            itemLastNetworkAt.set(itemKey, now)
            response = await fetchImpl(url, {
                headers: ANONYMOUS_GITHUB_HEADERS,
                signal: controller.signal
            })
            if (response.status === 403 || response.status === 429) {
                // Shared per-IP anonymous bucket — something else on the box may
                // have exhausted it.
                console.warn('[blocker-resolution] anonymous issue GET rate-limited', {
                    item: itemKey,
                    status: response.status
                })
                options.onRateLimited?.()
                const limited = { kind: 'rate_limited' as const }
                options.setSharedItemResult?.(itemKey, limited)
                return limited
            }
            if (!response.ok) {
                const miss = { kind: 'miss' as const }
                options.setSharedItemResult?.(itemKey, miss)
                return miss
            }
            // Keep the abort timer active through body consumption so a
            // stalled body cannot hold the serialized sweep past the deadline.
            const body = await response.json() as GithubIssueState
            if (!body || typeof body.state !== 'string') {
                const miss = { kind: 'miss' as const }
                options.setSharedItemResult?.(itemKey, miss)
                return miss
            }
            const ok = { kind: 'ok' as const, state: body }
            options.setSharedItemResult?.(itemKey, ok)
            return ok
        } catch {
            const miss = { kind: 'miss' as const }
            options.setSharedItemResult?.(itemKey, miss)
            return miss
        } finally {
            clearTimeout(timer)
        }
    }
}

export type BlockerResolutionSweepState = {
    /** In-memory last-check timestamps. Never written to SQLite. */
    lastCheckedAt: Map<string, number>
    /** Epoch ms until which GitHub GETs are skipped after 403/429. */
    githubRateLimitedUntil: number
    /**
     * Last `githubRateLimitedUntil` value we logged as an active backoff.
     * Keeps the "in backoff" warning to once per window so a 5s tick does
     * not spam — but still distinguishes quiet-from-rate-limit from
     * quiet-because-nothing-resolved.
     */
    loggedRateLimitedUntil: number
    /** Last anonymous GitHub network spend per `owner/repo#n`. */
    itemLastNetworkAt: Map<string, number>
    /**
     * @deprecated Alias of {@link itemLastNetworkAt} for older call sites.
     */
    repoLastNetworkAt: Map<string, number>
    /**
     * Shared GitHub GET counter for the current inactivity window. Charged
     * immediately before each outbound attempt so overlapping sweeps (if any)
     * cannot each hold a private budget.
     */
    githubRequestsThisTick: number
    /** Partial GitHub verdicts per session while a multi-ref footer is deferred. */
    githubVerdictBySession: Map<string, GithubVerdictCacheEntry>
    /**
     * Skip re-evaluating until this hub time for a specific footer revision.
     * Used for global GitHub backoff and per-item cooldown. Bound to
     * {@link notifyUpdatedAt} so a same-`at` replacement cannot inherit an
     * unrelated deadline.
     */
    githubRetryAfter: Map<string, { until: number; notifyUpdatedAt: number | null }>
    /**
     * Cached transcript probe text keyed by footer identity. Reused across
     * budget-deferred ticks so exhausting the GET budget does not re-decode
     * up to 200 messages every 5s until the waiter's turn arrives.
     */
    footerProbeCache: Map<string, { text: string | null; notifyUpdatedAt: number | null }>
}

export function createBlockerResolutionSweepState(): BlockerResolutionSweepState {
    const itemLastNetworkAt = new Map<string, number>()
    return {
        lastCheckedAt: new Map(),
        githubRateLimitedUntil: 0,
        loggedRateLimitedUntil: 0,
        itemLastNetworkAt,
        // Same map instance — syncEngine may still pass repoLastNetworkAt.
        repoLastNetworkAt: itemLastNetworkAt,
        githubRequestsThisTick: 0,
        githubVerdictBySession: new Map(),
        githubRetryAfter: new Map(),
        footerProbeCache: new Map()
    }
}

export type RunBlockerResolutionSweepInput = {
    sessions: readonly Session[]
    deps: BlockerResolutionDeps
    state: BlockerResolutionSweepState
    now?: number
    intervalMs?: number
    /** Max anonymous GitHub GETs this tick (not sessions). */
    maxPerTick?: number
    rateLimitBackoffMs?: number
    /**
     * Apply a clearance. Must call the existing blocked-ack path (status
     * correction only — no resume). Returns true when applied.
     * Caller must re-verify the session is still blocked (ordering guard).
     */
    applyClearance: (clearance: BlockerClearance) => boolean | Promise<boolean>
    /** Fresh session read for the ordering guard immediately before apply. */
    getSessionForApply?: (sessionId: string) => Session | null | undefined
    /**
     * Teardown / stop guard. Checked after awaits so a closed store is not
     * re-read for footer recovery or apply ordering.
     */
    isCancelled?: () => boolean
    enabled?: boolean
}

/**
 * One sweep pass. Rate-limited in memory; does not schedule its own timer.
 */
export async function runBlockerResolutionSweep(
    input: RunBlockerResolutionSweepInput
): Promise<BlockerClearance[]> {
    if (input.enabled === false) return []

    const now = input.now ?? Date.now()
    const intervalMs = input.intervalMs ?? BLOCKER_RESOLUTION_CHECK_INTERVAL_MS
    const maxGithubPerTick = input.maxPerTick ?? BLOCKER_RESOLUTION_MAX_PER_TICK
    // Least-recently-checked first so early sessions cannot monopolize the
    // anonymous quota while later waits starve after their items close.
    const candidates = listBlockerResolutionCandidates(input.sessions)
        .slice()
        .sort((a, b) => {
            const aLast = input.state.lastCheckedAt.get(a.id) ?? 0
            const bLast = input.state.lastCheckedAt.get(b.id) ?? 0
            if (aLast !== bLast) return aLast - bLast
            return a.id.localeCompare(b.id)
        })
    const cleared: BlockerClearance[] = []

    // Fresh shared budget for this sweep. Overlapping callers must also
    // serialize (syncEngine in-flight guard) so two sweeps cannot each reset.
    input.state.githubRequestsThisTick = 0

    // Observable degradation: "no clears" while in backoff must not look
    // identical to "nothing resolved". Log once per backoff window.
    if (
        now < input.state.githubRateLimitedUntil
        && input.state.loggedRateLimitedUntil !== input.state.githubRateLimitedUntil
    ) {
        console.warn('[blocker-resolution] GitHub checks deferred — in global backoff', {
            until: input.state.githubRateLimitedUntil,
            remainingMs: input.state.githubRateLimitedUntil - now
        })
        input.state.loggedRateLimitedUntil = input.state.githubRateLimitedUntil
    }

    // Share each fresh item response across waiters in this sweep so N
    // sessions on one PR clear together after a single GET.
    const sharedItemResults = new Map<string, GithubIssueFetchResult>()

    const evictSupersededSessionEntries = (sessionId: string, keepKey: string) => {
        const prefix = `${sessionId}:`
        for (const key of input.state.footerProbeCache.keys()) {
            if (key.startsWith(prefix) && key !== keepKey) {
                input.state.footerProbeCache.delete(key)
            }
        }
        for (const key of input.state.githubRetryAfter.keys()) {
            if (key.startsWith(prefix) && key !== keepKey) {
                input.state.githubRetryAfter.delete(key)
            }
        }
    }

    let probeRecoveriesThisSweep = 0
    let skippedForProbeBudget = false
    const maxProbeRecoveries = BLOCKER_RESOLUTION_MAX_PROBE_RECOVERIES_PER_SWEEP

    const resolveCachedProbeText = input.deps.getFooterProbeText
        ? (session: Session): string | null => {
            const notify = session.lastNotify
            if (!notify) return null
            const key = `${session.id}:${notifyBlockerKey(notify.at)}`
            const rev = notifyRevisionOf(session)
            const cached = input.state.footerProbeCache.get(key)
            // Successful recoveries stick across deferred ticks; null misses
            // must retry so an exact replay that puts the footer back in the
            // transcript window can clear (#2967).
            if (cached && cached.notifyUpdatedAt === rev && cached.text != null) {
                return cached.text
            }
            const text = input.deps.getFooterProbeText?.(session) ?? null
            evictSupersededSessionEntries(session.id, key)
            if (text != null) {
                input.state.footerProbeCache.set(key, {
                    text,
                    notifyUpdatedAt: rev
                })
            } else {
                input.state.footerProbeCache.delete(key)
            }
            return text
        }
        : undefined

    const makeDeps = (sessionId: string): BlockerResolutionDeps => ({
        ...input.deps,
        now,
        githubVerdictCache: input.state.githubVerdictBySession.get(sessionId) ?? null,
        setGithubVerdictCache: (entry) => {
            if (!entry) input.state.githubVerdictBySession.delete(sessionId)
            else input.state.githubVerdictBySession.set(sessionId, entry)
        },
        // Reuse recovered probe text across budget-deferred ticks.
        getFooterProbeText: resolveCachedProbeText
            ? (session) => {
                const notify = session.lastNotify
                if (!notify) return null
                const key = `${session.id}:${notifyBlockerKey(notify.at)}`
                const rev = notifyRevisionOf(session)
                const cached = input.state.footerProbeCache.get(key)
                if (cached && cached.notifyUpdatedAt === rev && cached.text != null) {
                    return cached.text
                }
                // Cap fresh transcript recoveries per sweep so a large blocked
                // backlog cannot decode every history window before I/O yields.
                if (probeRecoveriesThisSweep >= maxProbeRecoveries) {
                    skippedForProbeBudget = true
                    return null
                }
                probeRecoveriesThisSweep += 1
                return resolveCachedProbeText(session)
            }
            : undefined,
        fetchGithubIssue: async (ref) => {
            const itemKey = githubItemKey(ref.owner, ref.repo, ref.number)
            const shared = sharedItemResults.get(itemKey)
            if (shared) return shared
            // Skipped-by-backoff is deferral, not a completed check — do not
            // stamp the hourly session cooldown.
            if (now < input.state.githubRateLimitedUntil) {
                return {
                    kind: 'deferred',
                    retryAfter: input.state.githubRateLimitedUntil
                }
            }
            // Charge immediately before the outbound attempt (shared state).
            if (input.state.githubRequestsThisTick >= maxGithubPerTick) {
                return { kind: 'deferred' }
            }
            input.state.githubRequestsThisTick += 1
            const result = await input.deps.fetchGithubIssue(ref)
            // Item-cooldown deferral did not hit the wire — refund the charge.
            if (result.kind === 'deferred') {
                input.state.githubRequestsThisTick = Math.max(0, input.state.githubRequestsThisTick - 1)
                return result
            }
            sharedItemResults.set(itemKey, result)
            if (result.kind === 'rate_limited') {
                const backoff = input.rateLimitBackoffMs ?? BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS
                const until = Math.max(input.state.githubRateLimitedUntil, now + backoff)
                if (until !== input.state.githubRateLimitedUntil) {
                    console.warn('[blocker-resolution] entering global GitHub backoff', {
                        until,
                        backoffMs: backoff,
                        repo: `${ref.owner}/${ref.repo}`,
                        number: ref.number
                    })
                    input.state.loggedRateLimitedUntil = 0
                }
                input.state.githubRateLimitedUntil = until
            }
            return result
        }
    })

    for (const session of candidates) {
        if (input.isCancelled?.()) return cleared
        const last = input.state.lastCheckedAt.get(session.id) ?? 0
        if (now - last < intervalMs) continue
        const footerKey = session.lastNotify
            ? `${session.id}:${notifyBlockerKey(session.lastNotify.at)}`
            : session.id
        const footerRev = notifyRevisionOf(session)
        const retryEntry = input.state.githubRetryAfter.get(footerKey)
        if (retryEntry) {
            // Same author `at` with a newer notify revision is a replacement —
            // discard the unrelated GitHub deferral deadline.
            if (retryEntry.notifyUpdatedAt !== footerRev) {
                input.state.githubRetryAfter.delete(footerKey)
                input.state.footerProbeCache.delete(footerKey)
            } else if (now < retryEntry.until) {
                continue
            } else {
                input.state.githubRetryAfter.delete(footerKey)
            }
        }

        // During global GitHub backoff, defer only waits whose *parsed*
        // auto-clearable dependency is GitHub. Peer-only waits still run;
        // key by footer so a replacement peer wait is not stuck on backoff.
        if (
            now < input.state.githubRateLimitedUntil
            && input.deps.githubChecksEnabled !== false
            && session.lastNotify
        ) {
            const note = session.lastNotify.note ?? ''
            const clearable = selectAutoClearableBlockerReferences(note, {
                externalRefs: session.metadata?.externalRefs as ExternalRef[] | null | undefined,
                selfSessionId: session.id
            })
            if (clearable.some((ref) => ref.kind === 'github')) {
                evictSupersededSessionEntries(session.id, footerKey)
                input.state.githubRetryAfter.set(footerKey, {
                    until: input.state.githubRateLimitedUntil,
                    notifyUpdatedAt: footerRev
                })
                continue
            }
        }

        // Yield between candidates so transcript recovery cannot starve REST /
        // Socket.IO on a large blocked backlog (same pattern as notify backfill).
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (input.isCancelled?.()) return cleared

        let detailed: EvaluateBlockedSessionResult
        try {
            detailed = await evaluateBlockedSessionDetailed(session, makeDeps(session.id))
        } catch (error) {
            console.error('[blocker-resolution] evaluate failed', {
                sessionId: session.id,
                error
            })
            continue
        }

        if (input.isCancelled?.()) return cleared

        // Probe-recovery cap: leave unstamped so the next tick continues the backlog.
        if (skippedForProbeBudget) {
            skippedForProbeBudget = false
            continue
        }

        // Budget / item-cooldown / global-backoff deferral — retry next tick
        // unless a concrete retryAfter was provided (item cooldown or backoff).
        if (detailed.deferred) {
            const until = detailed.retryAfter
                ?? (now < input.state.githubRateLimitedUntil
                    ? input.state.githubRateLimitedUntil
                    : 0)
            if (until > now) {
                evictSupersededSessionEntries(session.id, footerKey)
                input.state.githubRetryAfter.set(footerKey, {
                    until,
                    notifyUpdatedAt: footerRev
                })
            }
            continue
        }

        input.state.lastCheckedAt.set(session.id, now)

        const clearance = detailed.clearance
        if (!clearance) continue

        if (input.isCancelled?.()) return cleared

        // Ordering guard: the session may have moved on while we awaited GitHub.
        const latest = input.getSessionForApply?.(clearance.sessionId) ?? session
        if (!sessionStillHasBlocker(latest, clearance, {
            getFooterProbeText: resolveCachedProbeText
        })) continue

        try {
            const applied = await input.applyClearance(clearance)
            if (applied) cleared.push(clearance)
        } catch (error) {
            console.error('[blocker-resolution] apply failed', {
                sessionId: session.id,
                error
            })
        }
    }

    // Drop cooldown / cache entries for sessions that no longer exist.
    if (
        input.state.lastCheckedAt.size > 0
        || input.state.githubVerdictBySession.size > 0
        || input.state.githubRetryAfter.size > 0
        || input.state.footerProbeCache.size > 0
    ) {
        const live = new Set(input.sessions.map((session) => session.id))
        for (const id of input.state.lastCheckedAt.keys()) {
            if (!live.has(id)) input.state.lastCheckedAt.delete(id)
        }
        for (const id of input.state.githubVerdictBySession.keys()) {
            if (!live.has(id)) input.state.githubVerdictBySession.delete(id)
        }
        for (const key of input.state.githubRetryAfter.keys()) {
            const sessionId = key.split(':')[0]
            if (sessionId && !live.has(sessionId)) input.state.githubRetryAfter.delete(key)
        }
        for (const key of input.state.footerProbeCache.keys()) {
            const sessionId = key.split(':')[0]
            if (sessionId && !live.has(sessionId)) input.state.footerProbeCache.delete(key)
        }
    }

    return cleared
}

/**
 * Kill switch for the whole sweep (peer + GitHub). Default on.
 * Explicit `HAPI_BLOCKER_RESOLUTION=0|false|off` forces off. GitHub network
 * is gated separately by hub `githubPrAwareness` — see module header.
 */
export function isBlockerResolutionEnabled(
    env: Record<string, string | undefined> = process.env
): boolean {
    const raw = env.HAPI_BLOCKER_RESOLUTION
    if (raw !== undefined && raw.trim() !== '') {
        const normalized = raw.trim().toLowerCase()
        if (normalized === '0' || normalized === 'false' || normalized === 'off') {
            return false
        }
    }
    return true
}

export type BlockerResolutionIntervalOptions = {
    /** Hub `githubPrAwareness`. When false, peer-only path uses the 15m cadence. */
    githubChecksEnabled?: boolean
}

/**
 * Per-session check interval. Peer-only (github checks off): 15m.
 * With githubPrAwareness on: 60m (anonymous 60/h budget).
 */
export function blockerResolutionCheckIntervalMs(
    options: BlockerResolutionIntervalOptions = {}
): number {
    if (options.githubChecksEnabled === false) {
        return BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS
    }
    return BLOCKER_RESOLUTION_CHECK_INTERVAL_MS
}

// Re-export parse helpers so tests / callers can import from one place.
export type {
    BlockerReference,
    GithubBlockerReference,
    SessionBlockerReference,
    UnresolvedBlockerReference
}
export {
    blockerReferenceKey,
    collectBlockerProbeText,
    isClippedNotifyNote,
    parseBlockerReferences,
    selectAutoClearableBlockerReferences
}
