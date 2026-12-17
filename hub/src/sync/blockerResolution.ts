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
 * A per-repo cooldown ({@link BLOCKER_RESOLUTION_REPO_COOLDOWN_MS}) sits
 * beside the per-session one so one chatty footer cannot enumerate the
 * hub's anonymous budget across many repos.
 *
 * ## Rate limit math (why the cooldown is load-bearing)
 *
 * The inactivity tick fires every 5s (`syncEngine` `setInterval(..., 5_000)`).
 * Unauthenticated GitHub REST is **60 requests/hour per IP** (shared with
 * anything else on the box). Defaults below keep opted-in traffic under that:
 *
 * - at most {@link BLOCKER_RESOLUTION_MAX_PER_TICK} probes per 5s tick
 * - each session rechecked at most once per
 *   {@link BLOCKER_RESOLUTION_CHECK_INTERVAL_MS} (60 minutes) when GitHub
 *   checks are on — ~1N/hour; peer-only uses
 *   {@link BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS} (15 minutes)
 * - each repo re-spent at most once per
 *   {@link BLOCKER_RESOLUTION_REPO_COOLDOWN_MS} (15 minutes)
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
    notifyBlockerKey,
    SESSION_LIFECYCLE_ARCHIVED
} from '@hapi/protocol'
import type { ExternalRef, Session } from '@hapi/protocol/types'
import {
    blockerReferenceKey,
    collectBlockerProbeText,
    parseBlockerReferences,
    type BlockerReference,
    type GithubBlockerReference,
    type SessionBlockerReference
} from './blockerReference'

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

/** Cap probes per 5s inactivity tick. */
export const BLOCKER_RESOLUTION_MAX_PER_TICK = 2

/**
 * Global backoff after GitHub 403 / 429. Fail closed for the triggering ref;
 * skip further GitHub GETs until this window elapses.
 */
export const BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS = 30 * 60 * 1000

/**
 * Per-repo cooldown between anonymous issue GETs. Bounds enumeration from
 * agent-named repos across the hub's shared anonymous budget.
 */
export const BLOCKER_RESOLUTION_REPO_COOLDOWN_MS = 15 * 60 * 1000

/**
 * Stable machine-readable prefix on `blocked_ack_reason` for hub auto-clears.
 * Operator-typed reasons must not use this prefix. Variant B can grep it.
 */
export const AUTO_RESOLVED_REASON_PREFIX = 'auto-resolved:'

export type BlockerResolutionVerdict = 'resolved' | 'open' | 'unknown'

export type GithubIssueState = {
    state: string
    pull_request?: unknown
}

export type GithubIssueFetchResult =
    | { kind: 'ok'; state: GithubIssueState }
    | { kind: 'miss' }
    | { kind: 'rate_limited' }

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
}

export function githubRepoKey(owner: string, repo: string): string {
    return `${owner.toLowerCase()}/${repo.toLowerCase()}`
}

export type BlockerClearance = {
    sessionId: string
    reason: string
    observedAt: number
    observedKey: string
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
 */
export function sessionStillHasBlocker(
    session: Session | null | undefined,
    clearance: Pick<BlockerClearance, 'observedKey'>
): boolean {
    if (!session) return false
    const notify = session.lastNotify
    if (!notify || !isBlockedNotifyStatus(notify.status)) return false
    if (notifyBlockerKey(notify.at) !== clearance.observedKey) return false
    if (isNotifyAlreadyAcked(session)) return false
    return true
}

/**
 * Sessions whose stored notify footer still looks blocked to the list.
 * Skips already-acked footers and anything without a blocking status.
 */
export function listBlockerResolutionCandidates(
    sessions: readonly Session[]
): Session[] {
    return sessions.filter((session) => {
        const notify = session.lastNotify
        if (!notify) return false
        if (!isBlockedNotifyStatus(notify.status)) return false
        if (isNotifyAlreadyAcked(session)) return false
        return true
    })
}

export function resolveGithubBlocker(
    state: GithubIssueState | null
): BlockerResolutionVerdict {
    if (!state || typeof state.state !== 'string') return 'unknown'
    const normalized = state.state.trim().toLowerCase()
    if (normalized === 'closed') return 'resolved'
    if (normalized === 'open') return 'open'
    return 'unknown'
}

/**
 * Peer dependency cleared?
 *
 * Extends the same blocked/non-blocking vocabulary the notify ingest already
 * uses (`isBlockedNotifyStatus` / `isNonBlockingNotifyStatus`). Archived
 * peers are treated as resolved — the dependency chain is over. Missing or
 * unrecognized state stays `unknown` (fail closed).
 */
export function resolveSessionBlocker(
    peer: Session | null | undefined
): BlockerResolutionVerdict {
    if (!peer) return 'unknown'
    if (peer.metadata?.lifecycleState === SESSION_LIFECYCLE_ARCHIVED) {
        return 'resolved'
    }
    const notify = peer.lastNotify
    if (!notify) return 'unknown'
    if (isNonBlockingNotifyStatus(notify.status)) return 'resolved'
    if (isBlockedNotifyStatus(notify.status)) {
        const ack = peer.blockedAck
        if (ack) {
            const key = notifyBlockerKey(notify.at)
            if (ack.keys && ack.keys.length > 0) {
                if (ack.keys.includes(key)) return 'resolved'
            } else if (notify.at <= ack.at) {
                return 'resolved'
            }
        }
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
    namespace: string
): Promise<BlockerResolutionVerdict> {
    if (ref.kind === 'github') {
        if (deps.githubChecksEnabled === false) return 'unknown'
        try {
            const result = await deps.fetchGithubIssue(ref)
            if (result.kind === 'rate_limited' || result.kind === 'miss') {
                return 'unknown'
            }
            return resolveGithubBlocker(result.state)
        } catch {
            return 'unknown'
        }
    }
    return resolveSessionBlocker(deps.getSession(ref.sessionId, namespace))
}

function formatRef(ref: BlockerReference): string {
    if (ref.kind === 'github') {
        return `${ref.owner}/${ref.repo}#${ref.number}`
    }
    return `session:${ref.sessionId}`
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

/**
 * Evaluate one blocked session. Returns a clearance only when every parsed
 * reference is confidently resolved. Zero refs / any open / any unknown → null
 * (leave the status alone).
 */
export async function evaluateBlockedSession(
    session: Session,
    deps: BlockerResolutionDeps
): Promise<BlockerClearance | null> {
    const notify = session.lastNotify
    if (!notify || !isBlockedNotifyStatus(notify.status)) return null
    if (isNotifyAlreadyAcked(session)) return null

    const text = collectBlockerProbeText([notify.note])
    const refs = parseBlockerReferences(text, {
        externalRefs: session.metadata?.externalRefs as ExternalRef[] | null | undefined,
        selfSessionId: session.id
    })
    if (refs.length === 0) return null

    const verdicts: Array<{ ref: BlockerReference; verdict: BlockerResolutionVerdict }> = []
    for (const ref of refs) {
        const verdict = await checkBlockerReference(ref, deps, session.namespace)
        verdicts.push({ ref, verdict })
        if (verdict !== 'resolved') return null
    }

    return {
        sessionId: session.id,
        reason: buildAutoResolvedReason(verdicts.map(({ ref }) => ref)),
        observedAt: notify.at,
        observedKey: notifyBlockerKey(notify.at),
        refs: verdicts.map(({ ref }) => ref)
    }
}

export type DefaultGithubFetchOptions = {
    fetchImpl?: typeof fetch
    /** Called when GitHub returns 403 or 429 so the sweep can back off globally. */
    onRateLimited?: () => void
    /** Shared with sweep state — last network spend per repo. */
    repoLastNetworkAt?: Map<string, number>
    now?: () => number
    repoCooldownMs?: number
}

const ANONYMOUS_GITHUB_HEADERS: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'hapi-hub-blocker-resolution'
}

/**
 * Default github.com issues GET. Works for PRs (Issues API returns them with
 * `pull_request` set). `closed` covers both merged and closed-unmerged.
 *
 * **Always anonymous** — visibility and state in one request. No credential,
 * no Authorization header, no separate publicness cache (Variant A).
 *
 * 403 / 429 → `rate_limited` (fail closed + caller backs off).
 * 404 / any other non-OK / parse failure → `miss` (private-or-absent and
 * nonexistent are indistinguishable anonymously — no oracle).
 */
export function createGithubIssueFetcher(
    options: DefaultGithubFetchOptions = {}
): (ref: GithubBlockerReference) => Promise<GithubIssueFetchResult> {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const repoLastNetworkAt = options.repoLastNetworkAt ?? new Map<string, number>()
    const repoCooldownMs = options.repoCooldownMs ?? BLOCKER_RESOLUTION_REPO_COOLDOWN_MS
    const nowFn = options.now ?? Date.now

    return async (ref) => {
        if (ref.host !== 'github.com') return { kind: 'miss' }

        const repoKey = githubRepoKey(ref.owner, ref.repo)
        const now = nowFn()
        const lastNetwork = repoLastNetworkAt.get(repoKey) ?? 0
        if (now - lastNetwork < repoCooldownMs) {
            return { kind: 'miss' }
        }

        const url =
            `https://api.github.com/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}/issues/${ref.number}`
        let response: Response
        try {
            repoLastNetworkAt.set(repoKey, now)
            response = await fetchImpl(url, { headers: ANONYMOUS_GITHUB_HEADERS })
        } catch {
            return { kind: 'miss' }
        }
        if (response.status === 403 || response.status === 429) {
            // Shared per-IP anonymous bucket — something else on the box may
            // have exhausted it.
            console.warn('[blocker-resolution] anonymous issue GET rate-limited', {
                repo: repoKey,
                number: ref.number,
                status: response.status
            })
            options.onRateLimited?.()
            return { kind: 'rate_limited' }
        }
        if (!response.ok) return { kind: 'miss' }
        let body: GithubIssueState
        try {
            body = await response.json() as GithubIssueState
        } catch {
            return { kind: 'miss' }
        }
        if (!body || typeof body.state !== 'string') return { kind: 'miss' }
        return { kind: 'ok', state: body }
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
    /** Last anonymous GitHub network spend per owner/repo. */
    repoLastNetworkAt: Map<string, number>
}

export function createBlockerResolutionSweepState(): BlockerResolutionSweepState {
    return {
        lastCheckedAt: new Map(),
        githubRateLimitedUntil: 0,
        loggedRateLimitedUntil: 0,
        repoLastNetworkAt: new Map()
    }
}

export type RunBlockerResolutionSweepInput = {
    sessions: readonly Session[]
    deps: BlockerResolutionDeps
    state: BlockerResolutionSweepState
    now?: number
    intervalMs?: number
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
    const maxPerTick = input.maxPerTick ?? BLOCKER_RESOLUTION_MAX_PER_TICK
    const candidates = listBlockerResolutionCandidates(input.sessions)
    const cleared: BlockerClearance[] = []
    let checked = 0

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

    const deps: BlockerResolutionDeps = {
        ...input.deps,
        now,
        fetchGithubIssue: async (ref) => {
            if (now < input.state.githubRateLimitedUntil) {
                return { kind: 'rate_limited' }
            }
            const result = await input.deps.fetchGithubIssue(ref)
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
    }

    for (const session of candidates) {
        if (checked >= maxPerTick) break
        const last = input.state.lastCheckedAt.get(session.id) ?? 0
        if (now - last < intervalMs) continue

        input.state.lastCheckedAt.set(session.id, now)
        checked += 1

        let clearance: BlockerClearance | null = null
        try {
            clearance = await evaluateBlockedSession(session, deps)
        } catch (error) {
            console.error('[blocker-resolution] evaluate failed', {
                sessionId: session.id,
                error
            })
            continue
        }
        if (!clearance) continue

        // Ordering guard: the session may have moved on while we awaited GitHub.
        const latest = input.getSessionForApply?.(clearance.sessionId) ?? session
        if (!sessionStillHasBlocker(latest, clearance)) continue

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

    // Drop cooldown entries for sessions that no longer exist so the Map
    // cannot grow without bound across a long-lived hub.
    if (input.state.lastCheckedAt.size > 0) {
        const live = new Set(input.sessions.map((session) => session.id))
        for (const id of input.state.lastCheckedAt.keys()) {
            if (!live.has(id)) input.state.lastCheckedAt.delete(id)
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
export type { BlockerReference, GithubBlockerReference, SessionBlockerReference }
export { blockerReferenceKey, collectBlockerProbeText, parseBlockerReferences }
