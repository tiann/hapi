/**
 * Hub-owned GitHub credential for PR/issue awareness (tiann/hapi#2969).
 *
 * This module is settings.json-backed only. It never reads GITHUB_TOKEN /
 * GH_TOKEN (or any other process.env credential) and never mixes one in —
 * every GitHub API call below is authorized with exactly the token passed
 * to it by the caller, nothing implicit. A future consumer that wants to
 * choose between this credential and some other GitHub credential source
 * must define that precedence itself; this module takes no position on it
 * and does not resolve one on the caller's behalf.
 *
 * "No token", "token saved but unvalidated", "valid", "expired", and
 * "invalid" are distinct states on purpose — collapsing them to a boolean
 * is exactly the failure mode this feature exists to avoid.
 */

import { getSettingsFile, readSettingsOrThrow, readSettingsOrThrowCached, updateSettings, type Settings } from './settings'
import { maskSecret } from './providerCredentials'

const GITHUB_API_BASE = 'https://api.github.com'
const USER_AGENT = 'hapi-hub-github-credential'
const VISIBLE_REPOS_SAMPLE_LIMIT = 20
/**
 * Neither GitHub request previously had a deadline. A stalled request can
 * outlast the hub's own inbound connection to the browser -- the browser
 * reports a failed/timed-out save while the hub is still waiting on GitHub
 * and will commit the token once it finally responds, leaving the UI's
 * revision belief behind what's actually on disk. Applied per request (the
 * /user and /user/repos calls run sequentially, so a save's worst case is
 * additive, not one combined ceiling) -- still bounds what was previously
 * unbounded. Same convention as FCM_REQUEST_TIMEOUT_MS.
 */
const GITHUB_REQUEST_TIMEOUT_MS = 10_000

export type GithubCredentialCheckResult = 'valid' | 'invalid' | 'expired' | 'rate_limited' | 'error'

interface GithubCredentialCheckCommon {
    login: string | null
    /** ISO 8601, or null when GitHub reported no expiry (e.g. a classic PAT without one set). */
    expiresAt: string | null
    visibleRepoCount: number | null
    visibleRepos: string[]
    hasMoreRepos: boolean
    /**
     * Set when identity succeeded but the repository-visibility probe
     * itself failed or was rate-limited (distinct from a confirmed zero:
     * that case leaves this null and `visibleRepoCount` at `0`, not `null`).
     */
    visibleReposError: string | null
    /** Only present for classic PATs / OAuth tokens (`X-OAuth-Scopes`); fine-grained tokens don't send it. */
    classicScopes: string[] | null
    error: string | null
    checkedAt: string
}

/**
 * `result`/`expiredReason` are a discriminated pair, not two independent
 * fields, on purpose: round 10 added `expiredReason` as a plain optional
 * field alongside `result`, and round 11 found an exit that set
 * `result: 'expired'` with a value `expiredReason` that was *internally
 * consistent* but *architecturally wrong* for that exit (a 2xx response
 * has no rejection to infer a cause from). A hand-checked "did every exit
 * set this" pass caught the FIRST four carried-forward facts in this
 * module (see the exhaustiveness note on `confirmedExpiresAt` below) but
 * cannot catch a FIFTH fact added later unless re-run by hand every time
 * -- `deriveConfirmedState` already solves this correctly by switching on
 * an enum the type system forces every branch to populate; this type
 * does the same for `expiredReason`, so a future exit that forgets it, or
 * sets it on the wrong `result`, is a compile error instead of a sixth
 * review-round finding.
 *
 * `expiredReason`: 'confirmed' means GitHub's own rejection message said
 * so. 'inferred' means the hub reasoned it from comparing a recorded
 * expiry to the clock, with no message and no earlier-caught revocation
 * either -- two true observations (GitHub rejected it; the recorded
 * expiry has passed) with no evidence of their causal order. Presenting
 * both with the same certainty would assert a cause the hub never
 * actually established.
 */
export type GithubCredentialCheck = GithubCredentialCheckCommon & (
    | { result: 'expired'; expiredReason: 'confirmed' | 'inferred' }
    | { result: Exclude<GithubCredentialCheckResult, 'expired'>; expiredReason: null }
)

export interface GithubCredentialStatus {
    configured: boolean
    hint: string | null
    /** True when the token looks like a classic token with broad (e.g. `repo`) access. */
    broadScopeWarning: boolean
    check: GithubCredentialCheck | null
    /**
     * The date actually used to infer `check.result === 'expired'` with
     * `expiredReason === 'inferred'` -- separate from `check.expiresAt`
     * because that field can carry a DIFFERENT, fresher (but unconfirmed)
     * date from the same 401 response's own header, while the inference
     * itself is drawn from the last CONFIRMED date, which may be older.
     * Without exposing this, the page has no way to show a date that
     * actually agrees with its own "recorded expiry has also passed"
     * headline for that case. `null` whenever nothing has ever been
     * confirmed for this token.
     */
    confirmedExpiresAt: string | null
    /**
     * Opaque monotonic counter. A caller that wants to save a replacement
     * must echo this back as `expectedRevision` on the PUT — see
     * {@link setGithubCredential}'s doc comment for why that's required
     * rather than optional.
     */
    revision: number
}

export interface StoredGithubCredential {
    token?: string
    check?: GithubCredentialCheck
    /** Bumped on every save or clear. Lets a guard detect "something changed" even when a mutation's token happens to equal what was there before (e.g. a concurrent clear-then-same-value-reset), which token equality alone cannot. */
    revision?: number
    /**
     * Stamped at the START of a startup recheck attempt, before the network
     * call — independent of `check.checkedAt`, which only updates if the
     * attempt actually completes. Without this, a hub that restarts faster
     * than it can finish one check (network call + settings write) would
     * see the stored check as perpetually overdue and fire a fresh startup
     * recheck on every single restart, with no floor on the rate.
     */
    lastRecheckAttemptAt?: string
    /**
     * Expiry as last confirmed by a check that itself SUCCEEDED (result
     * 'valid' or 'expired'), for this exact token. `check.expiresAt` alone
     * is not enough: a transient failure (network error, rate limit)
     * overwrites `check.result` to 'error'/'rate_limited' while still
     * correctly carrying the expiry value forward, which silently erases
     * the fact that the expiry was ever *confirmed* — leaving a later
     * generic 401 unable to tell "confirmed expiry, clock passed it" from
     * "no confirmed evidence at all." This field survives transient
     * failures for the same token; it only updates on another successful
     * check, and resets when the token changes.
     */
    confirmedExpiresAt?: string | null
    /**
     * Sticky once true: a generic 401 was observed for this token while
     * `confirmedExpiresAt` was still in the future — genuine revocation
     * evidence, as opposed to the clock merely catching up to a date. Once
     * set, it must keep taking precedence over a later "the confirmed
     * expiry has since elapsed" inference — revocation doesn't un-happen
     * just because time passed.
     */
    confirmedInvalidBeforeExpiry?: boolean
    /**
     * Sticky once true: GitHub's own 401 message confirmed this token is
     * expired. Set independently of `confirmedExpiresAt`, which can't
     * represent "confirmed expired, no date" on its own (a date-or-nothing
     * field, so that case and "no evidence at all" both collapse to
     * `null`) -- AND which can hold a STALE carried-forward date even on a
     * dateless confirmation (resolveExpiresAt carries the last known value
     * forward when no fresh header arrives), so gating this flag on
     * `expiresAt === null` would miss that case too. Without this, the
     * very next 401 that lacks its own message or date evidence would
     * reclassify as 'invalid', discarding a GitHub-confirmed diagnosis for
     * a weaker default. A token doesn't un-expire; reset only by a genuine
     * 'valid' check or a token change, same as the other confirmed-state
     * fields.
     */
    confirmedExpiredWithoutDate?: boolean
}

type FetchLike = typeof fetch

/** CR/LF (or any other control character) in a header value — reject before this ever reaches fetch. */
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/

function githubHeaders(token: string): Record<string, string> {
    return {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': USER_AGENT,
    }
}

/** GitHub sends `github-authentication-token-expiration: 2024-01-01 00:00:00 UTC`. */
function parseExpiration(header: string | null): string | null {
    if (!header) return null
    const normalized = header.trim().replace(' UTC', 'Z').replace(' ', 'T')
    const parsed = new Date(normalized)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
}

/**
 * The ONLY place `expiresAt` gets decided, for every branch of
 * {@link checkGithubToken} — including the ones with no response to read a
 * header from. Three separate rounds of review each found a different
 * branch independently getting this wrong (401 nulling it, a replacement
 * inheriting it, a network error nulling it); the fix is not a fourth
 * branch-local patch, it's removing every branch's ability to decide this
 * for itself. Fresh header wins; otherwise the previous (identity-gated)
 * value; otherwise null.
 */
function resolveExpiresAt(freshHeader: string | null, previousExpiresAt: string | null): string | null {
    return parseExpiration(freshHeader) ?? previousExpiresAt
}

function parseScopes(header: string | null): string[] | null {
    if (!header) return null
    const scopes = header.split(',').map((scope) => scope.trim()).filter(Boolean)
    return scopes.length > 0 ? scopes : null
}

/**
 * Primary rate limit zeroes `x-ratelimit-remaining`. GitHub's *secondary*
 * limit (abuse detection, concurrent-request throttling) is a separate
 * bucket that doesn't touch that header — it signals instead via
 * `Retry-After` or a body message naming "secondary rate limit" / "abuse
 * detection". Missing that case sent a throttle through the generic
 * "could not reach GitHub" error path, the wrong actionable state for a
 * user to see (there was no connectivity problem at all).
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */
function isRateLimited(response: Response, bodyMessage: string | null): boolean {
    if (response.status === 429) return true
    if (response.status !== 403) return false
    if (response.headers.get('x-ratelimit-remaining') === '0') return true
    if (response.headers.get('retry-after')) return true
    return bodyMessage !== null && /secondary rate limit|abuse detection/i.test(bodyMessage)
}

function hasBroadScope(scopes: string[] | null): boolean {
    if (!scopes) return false
    return scopes.some((scope) => scope === 'repo' || scope.startsWith('admin:'))
}

type VisibleReposResult =
    | { count: number; sample: string[]; hasMore: boolean }
    | { rateLimited: true; retryAfterSeconds: number | null }
    | null

async function fetchVisibleRepos(
    token: string,
    fetchImpl: FetchLike
): Promise<VisibleReposResult> {
    try {
        const response = await fetchImpl(`${GITHUB_API_BASE}/user/repos?per_page=100&sort=full_name`, {
            headers: githubHeaders(token),
            signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        })
        if (!response.ok) {
            // Distinct from any other probe failure: a throttled response
            // carries its own retry deadline, and discarding that down to
            // a generic "try again shortly" invites an owner to retry
            // (both GitHub requests, via "Check now") before the window
            // closes, which only extends the throttle rather than clearing
            // it. GitHub's secondary rate limit (abuse detection) doesn't
            // reliably set `Retry-After` or a zeroed `x-ratelimit-remaining`
            // -- it can signal through the body message alone, the same
            // reason the /user check above reads its own body for this --
            // so this has to read the body too, not skip it as "not worth
            // it for a list endpoint".
            const errorBody: unknown = await response.json().catch(() => null)
            const bodyMessage = errorBody && typeof errorBody === 'object' && typeof (errorBody as { message?: unknown }).message === 'string'
                ? (errorBody as { message: string }).message
                : null
            if (isRateLimited(response, bodyMessage)) {
                const retryAfter = response.headers.get('retry-after')
                const retryAfterSeconds = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) : null
                return { rateLimited: true, retryAfterSeconds }
            }
            return null
        }
        const body: unknown = await response.json().catch(() => null)
        if (!Array.isArray(body)) return null
        const names = body
            .map((repo) => (repo && typeof repo === 'object' ? (repo as { full_name?: unknown }).full_name : undefined))
            .filter((name): name is string => typeof name === 'string')
        const linkHeader = response.headers.get('link') ?? ''
        return {
            count: names.length,
            sample: names.slice(0, VISIBLE_REPOS_SAMPLE_LIMIT),
            hasMore: linkHeader.includes('rel="next"'),
        }
    } catch {
        return null
    }
}

/**
 * Validate a token against the GitHub REST API and report what it can see.
 * Never throws, and never echoes raw exception text or header-construction
 * errors — a submitted token containing CR/LF makes Bun's fetch reject the
 * malformed Authorization header with an error whose message embeds the
 * entire header value (the token itself); copying that into the returned/
 * persisted `error` field would leak the credential right back out through
 * the API response, settings.json, and every later status read.
 *
 * `previousRecord` is whatever credential is currently stored, or null —
 * the whole thing, not a plucked-out field. Its satellite data (right now,
 * just `check.expiresAt`) only means anything in relation to the token it
 * was computed for, so this function — the one place that reads it —
 * decides identity (byte equality, right now) itself before using any of
 * it, rather than trusting each caller to remember to gate it. A caller
 * validating a genuine *replacement* token just passes the old record
 * through unfiltered; nothing is inherited because the identity check
 * fails, by construction, not because the caller special-cased it.
 *
 * This is deliberately a different question from the revision counter used
 * elsewhere in this module: identity ("is this the same credential right
 * now") is answered by value equality; "did anything change across time"
 * needs a counter, because equal values can still mean something happened
 * (see validateAndPersist). Conflating the two is how expiry-inheritance
 * and the resurrection race were the same shape of bug one level apart.
 */
export type GithubCredentialPreviousRecord = Pick<
    StoredGithubCredential,
    'token' | 'check' | 'confirmedExpiresAt' | 'confirmedInvalidBeforeExpiry' | 'confirmedExpiredWithoutDate'
>

export async function checkGithubToken(
    token: string,
    fetchImpl: FetchLike = fetch,
    previousRecord: GithubCredentialPreviousRecord | null = null
): Promise<GithubCredentialCheck> {
    const checkedAt = new Date().toISOString()
    const sameCredential = previousRecord?.token === token
    // Every resolveExpiresAt fallback below reads THIS (confirmed-only),
    // never `previousRecord.check?.expiresAt` -- a display-only date from a
    // non-confirming response (rate_limited/invalid/error carrying forward
    // a header that happened to be present, or simply the last thing shown)
    // must not become this round's `expiresAt`, because deriveConfirmedState
    // promotes a 'valid'/'expired' result's `expiresAt` directly into
    // `confirmedExpiresAt` -- laundering an unconfirmed display value into
    // confirmed evidence the moment a later check succeeds with no fresh
    // header of its own. Rooting every fallback in the confirmed lineage
    // instead means a successful check with no header re-confirms the last
    // genuinely confirmed date (or null), never a speculative one.
    const confirmedExpiresAt = sameCredential ? (previousRecord.confirmedExpiresAt ?? null) : null
    const confirmedInvalidBeforeExpiry = sameCredential && (previousRecord.confirmedInvalidBeforeExpiry ?? false)
    const confirmedExpiredWithoutDate = sameCredential && (previousRecord.confirmedExpiredWithoutDate ?? false)
    // A true network failure has no response to read `X-OAuth-Scopes` from,
    // and a transient HTTP failure (rate limit, 5xx) commonly gets a real
    // response whose error-page body carries no such header either --
    // "couldn't ask" is not the same fact as "GitHub says no broad scope",
    // and treating it that way silently clears a genuine broad-scope
    // warning for a token that's still exactly as broad as it was. The
    // success and 401 paths trust the header fresh WHEN THE RESPONSE SENT
    // ONE (headers arrive before the body, so a body-parse failure doesn't
    // make an already-read header suspect) -- but an absent header on any
    // 2xx, including the unreadable-identity-body case below, is still
    // "didn't say", same as the no-response, rate_limited, and
    // generic-error branches (see scopesForTransientFailure) that already
    // fall back to this.
    const previousClassicScopes = sameCredential ? (previousRecord.check?.classicScopes ?? null) : null

    if (CONTROL_CHAR_PATTERN.test(token)) {
        return {
            result: 'invalid',
            login: null,
            expiresAt: resolveExpiresAt(null, confirmedExpiresAt),
            expiredReason: null,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes: null,
            error: 'Token contains invalid characters',
            checkedAt,
        }
    }

    let response: Response
    try {
        response = await fetchImpl(`${GITHUB_API_BASE}/user`, {
            headers: githubHeaders(token),
            signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        })
    } catch (error) {
        // Never log the raw exception here -- same rule as the returned
        // `error` field below, applied to the hub log too: a CR/LF-poisoned
        // Authorization header makes fetch throw with the token embedded in
        // its message, and `console.error(error)` would print that message
        // (and the stack it's attached to) straight into the hub log.
        console.error('[github-credential] fetch to GitHub failed:', error instanceof Error ? error.name : typeof error)
        return {
            result: 'error',
            login: null,
            expiresAt: resolveExpiresAt(null, confirmedExpiresAt),
            expiredReason: null,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes: previousClassicScopes,
            error: 'Network error contacting GitHub',
            checkedAt,
        }
    }

    const expiresAt = resolveExpiresAt(response.headers.get('github-authentication-token-expiration'), confirmedExpiresAt)
    const classicScopes = parseScopes(response.headers.get('x-oauth-scopes'))

    if (response.status === 401) {
        const body: unknown = await response.json().catch(() => null)
        const message = body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
            ? (body as { message: string }).message
            : null
        // GitHub answers an actually-expired token with 401 (not a 200 + past
        // expiration header), so "expired" has to be read out of this branch
        // too, not just the success path below — and the 401 body often
        // doesn't say "expired" at all, so fall back to the previously known
        // expiry rather than treating every generic 401 as "invalid".
        //
        // previouslyExpired deliberately checks that the known expiry is
        // actually in the PAST, not merely that one is known — a revoked or
        // rotated token also 401s generically, and if its stored expiry is
        // still in the future, that's "invalid" (revoked), not "expired".
        // Folding revoked into expired would point the user at the wrong
        // fix (wait for renewal, when the real problem is revocation).
        //
        // A stored expiry is evidence with a provenance, not a fact: it
        // means "GitHub told us this, about this token, during a check that
        // succeeded." It may still inform *display* regardless of
        // provenance (resolveExpiresAt above carries it forward either way)
        // — but it may only license *reclassifying* a later generic 401 as
        // "expired" when it traces back to a check that itself succeeded.
        //
        // That is NOT the same question as "did the immediately-previous
        // check succeed" — a transient failure (network error, rate limit)
        // overwrites the immediately-previous check's `result` while still
        // correctly carrying `expiresAt` forward, which would otherwise
        // erase the fact that the expiry WAS confirmed two checks ago.
        // `confirmedExpiresAt` tracks the provenance separately and
        // survives transient failures for the same token; only another
        // SUCCESSFUL check (or a token change) updates it.
        //
        // `confirmedInvalidBeforeExpiry` is the mirror case: once a 401 is
        // confirmed revocation (it arrived while the confirmed expiry was
        // still future), that stays true for this token's lifetime and
        // keeps taking precedence even after the clock later passes —
        // revocation doesn't un-happen just because time did.
        const messageSaysExpired = message !== null && /expired/i.test(message)
        const confirmedExpiryHasPassed = confirmedExpiresAt !== null
            && new Date(confirmedExpiresAt).getTime() <= Date.now()
        // Built as one discriminated value, not two independent variables
        // (`expired` + a separately-computed `expiredReason`) -- the
        // compiler then enforces that `result: 'expired'` always carries a
        // real reason and every other result carries none, the same
        // exhaustiveness GithubCredentialCheck's own type declares.
        // GitHub's own word is confirmation; the clock-comparison fallback
        // is an inference from two true facts (rejected; recorded expiry
        // passed) with no evidence of which caused which -- see
        // GithubCredentialCheck.expiredReason's doc comment.
        // `confirmedExpiredWithoutDate` is the mirror of `confirmedExpiryHasPassed`
        // for the case where GitHub's own message confirmed expiry but gave
        // no date to carry forward in `confirmedExpiresAt` -- without it, a
        // confirmed-but-dateless diagnosis would discard itself on the very
        // next 401 that doesn't repeat the message, reclassifying as
        // 'invalid' on strictly less evidence than this token's own history
        // already established. Carries the SAME 'confirmed' strength
        // forward, not 'inferred': this traces back to GitHub's own words,
        // not a clock guess.
        const expiryStatus: { result: 'expired'; expiredReason: 'confirmed' | 'inferred' } | { result: 'invalid'; expiredReason: null } =
            messageSaysExpired || confirmedExpiredWithoutDate
                ? { result: 'expired', expiredReason: 'confirmed' }
                : confirmedExpiryHasPassed && !confirmedInvalidBeforeExpiry
                    ? { result: 'expired', expiredReason: 'inferred' }
                    : { result: 'invalid', expiredReason: null }
        return {
            ...expiryStatus,
            login: null,
            expiresAt,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes,
            error: message ?? 'GitHub rejected this token (bad credentials)',
            checkedAt,
        }
    }

    if (!response.ok) {
        const body: unknown = await response.json().catch(() => null)
        const message = body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
            ? (body as { message: string }).message
            : null
        // A transient HTTP failure (rate limit, 5xx) gets a real response,
        // but an error-page body commonly carries no `X-OAuth-Scopes`
        // header at all -- that's "this response didn't say", not "GitHub
        // confirmed no broad scope", same distinction as the no-response
        // network-exception case above. `parseScopes` can't tell an absent
        // header from one GitHub sent with an empty value (both are
        // falsy), so this falls back to the previous value in either case
        // -- a scopeless classic token still has to clear the warning on
        // its own next SUCCESSFUL check, not via a failure response.
        const scopesForTransientFailure = classicScopes ?? previousClassicScopes
        if (isRateLimited(response, message)) {
            const retryAfter = response.headers.get('retry-after')
            return {
                result: 'rate_limited',
                login: null,
                expiresAt,
                expiredReason: null,
                visibleRepoCount: null,
                visibleRepos: [],
                hasMoreRepos: false,
                visibleReposError: null,
                classicScopes: scopesForTransientFailure,
                error: message ?? (retryAfter
                    ? `GitHub rate-limited this check — retry in ${retryAfter}s`
                    : 'GitHub rate-limited this check — try again shortly'),
                checkedAt,
            }
        }
        return {
            result: 'error',
            login: null,
            expiresAt,
            expiredReason: null,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes: scopesForTransientFailure,
            error: message ?? `GitHub returned ${response.status}`,
            checkedAt,
        }
    }

    const body: unknown = await response.json().catch(() => null)
    const login = body && typeof body === 'object' && typeof (body as { login?: unknown }).login === 'string'
        ? (body as { login: string }).login
        : null
    // GitHub answered 2xx, but the body never arrived readable (the
    // response body stream timed out after headers, or the JSON was
    // malformed) -- a missing login here means the identity check could
    // not actually confirm an account, not "confirmed, nothing to report".
    // Reporting 'valid' anyway (as the fall-through below used to) told the
    // owner the token works while the one thing this check exists to prove
    // was never established, and would go on to probe repository
    // visibility for an identity that was never confirmed.
    if (login === null) {
        // Headers arrive before the body, so a body-parse failure alone
        // doesn't make an X-OAuth-Scopes header this response DID send
        // suspect -- but a response that sent no such header at all is
        // "this response didn't say", the same fact as the rate_limited/5xx
        // case above, not GitHub confirming the token lost its broad scope.
        // `classicScopes` only carries the header this response actually
        // sent (or null if absent); falling back to the previous value
        // only when it's null preserves that distinction.
        return {
            result: 'error',
            login: null,
            expiresAt,
            expiredReason: null,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes: classicScopes ?? previousClassicScopes,
            error: 'GitHub returned an unreadable identity response',
            checkedAt,
        }
    }
    const repos = await fetchVisibleRepos(token, fetchImpl)
    const reposRateLimited = repos !== null && 'rateLimited' in repos

    return {
        // Always 'valid' here, never a clock-based 'expired' -- GitHub
        // just accepted this exact request at the transport level, which
        // is stronger evidence than a recorded expiry header being stale.
        // The settings page's own expiryPassedSinceLastCheck (keyed on
        // `result === 'valid'` and `expiresAt` vs. the clock, evaluated at
        // render time) already surfaces "accepted, but the recorded expiry
        // has passed" as a distinct amber state -- reusing that is what
        // the round-11 finding on this line asked for, rather than a
        // second, conflicting classification that could show a rejection
        // headline for a request GitHub never rejected.
        result: 'valid',
        login,
        expiresAt,
        expiredReason: null,
        visibleRepoCount: repos && !reposRateLimited ? repos.count : null,
        visibleRepos: repos && !reposRateLimited ? repos.sample : [],
        hasMoreRepos: repos && !reposRateLimited ? repos.hasMore : false,
        // Identity succeeded even when the repos probe didn't — distinct
        // from a confirmed zero (fetchVisibleRepos returns a count:0
        // object for that, not null), so this is never set alongside a
        // real repo list. A rate-limited probe gets its own message with
        // the actual retry deadline, not the generic "try again shortly"
        // that invites a retry the still-active throttle would only extend.
        visibleReposError: reposRateLimited
            ? (repos.retryAfterSeconds !== null
                ? `GitHub rate-limited the repository check — retry in ${repos.retryAfterSeconds}s`
                : 'GitHub rate-limited the repository check — try again later')
            : repos === null
                ? 'Could not check repository visibility — try Check now again shortly.'
                : null,
        classicScopes,
        error: null,
        checkedAt,
    }
}

function readStored(settings: Settings | null): StoredGithubCredential {
    const raw = settings?.githubCredential
    return raw && typeof raw === 'object' ? raw : {}
}

function buildStatus(stored: StoredGithubCredential): GithubCredentialStatus {
    const token = stored.token
    return {
        configured: Boolean(token),
        hint: token ? maskSecret(token) : null,
        broadScopeWarning: hasBroadScope(stored.check?.classicScopes ?? null),
        check: stored.check ?? null,
        confirmedExpiresAt: stored.confirmedExpiresAt ?? null,
        revision: stored.revision ?? 0,
    }
}

/**
 * Computes the new `confirmedExpiresAt`/`confirmedInvalidBeforeExpiry` pair
 * for `token` given the just-completed `check`. Identity-gates its own
 * inputs (mirrors {@link checkGithubToken}'s own gate) so a replacement
 * token can never inherit a stale credential's provenance by accident —
 * the caller passes the previous record through unfiltered, same as
 * everywhere else in this module; there is nothing for it to reset itself.
 */
function deriveConfirmedState(
    token: string,
    check: GithubCredentialCheck,
    previousRecord: GithubCredentialPreviousRecord | null
): Pick<StoredGithubCredential, 'confirmedExpiresAt' | 'confirmedInvalidBeforeExpiry' | 'confirmedExpiredWithoutDate'> {
    const sameCredential = previousRecord?.token === token
    const previousConfirmedExpiresAt = sameCredential ? (previousRecord.confirmedExpiresAt ?? null) : null
    const previousConfirmedInvalidBeforeExpiry = sameCredential && (previousRecord.confirmedInvalidBeforeExpiry ?? false)
    const previousConfirmedExpiredWithoutDate = sameCredential && (previousRecord.confirmedExpiredWithoutDate ?? false)

    if (check.result === 'valid') {
        // A genuine success is authoritative and contradicts any earlier
        // "confirmed expired" diagnosis -- the token currently works.
        return { confirmedExpiresAt: check.expiresAt, confirmedInvalidBeforeExpiry: false, confirmedExpiredWithoutDate: false }
    }
    if (check.result === 'expired') {
        // Only a CONFIRMED expiry (GitHub's own message) may update
        // confirmedExpiresAt. An INFERRED one is a 401 rejection plus a
        // clock comparison -- weaker evidence than a successful check,
        // even though `check.expiresAt` can still carry a genuinely FRESH
        // header from this exact 401 response (GitHub sends headers on
        // error responses too). Promoting that fresh-but-unconfirmed date
        // would let a later 401 that happens to omit the header flip the
        // token from 'expired' back to 'invalid' purely because the
        // PREVIOUS 401's header moved the goalposts -- the date's
        // freshness doesn't make it any more authoritative than the
        // rejection it rode in on. Carry the previous confirmed date
        // forward unchanged for 'inferred', same as 'invalid' below.
        const confirmedExpiresAt = check.expiredReason === 'confirmed' ? check.expiresAt : previousConfirmedExpiresAt
        return {
            confirmedExpiresAt,
            confirmedInvalidBeforeExpiry: false,
            // Set whenever GitHub's own message confirmed expiry, full
            // stop -- NOT gated on check.expiresAt being null. An earlier
            // version gated on that too, reasoning "once a real date
            // exists, that field alone carries the fact" -- but
            // check.expiresAt can be a STALE date carried forward by
            // resolveExpiresAt from a previous successful check, not
            // evidence from THIS confirmation. Gating on it being null
            // meant a token with an old recorded date lost its "GitHub
            // said so" confirmation the moment that date-carrying path
            // intersected with a dateless "expired" message -- exactly
            // the carried-value-standing-in-for-two-facts shape this
            // module keeps hitting (see confirmedExpiresAt's own doc
            // comment). The two facts are independent: whether a date is
            // known, and whether GitHub's own words confirmed expiry.
            confirmedExpiredWithoutDate: check.expiredReason === 'confirmed',
        }
    }
    if (check.result === 'invalid') {
        const confirmedBeforeExpiry = previousConfirmedExpiresAt === null
            || new Date(previousConfirmedExpiresAt).getTime() > Date.now()
        return {
            confirmedExpiresAt: previousConfirmedExpiresAt,
            confirmedInvalidBeforeExpiry: previousConfirmedInvalidBeforeExpiry || confirmedBeforeExpiry,
            confirmedExpiredWithoutDate: previousConfirmedExpiredWithoutDate,
        }
    }
    // rate_limited / error: a transient failure. Carry all three facts
    // forward unchanged rather than letting a bad-luck moment erase them.
    return {
        confirmedExpiresAt: previousConfirmedExpiresAt,
        confirmedInvalidBeforeExpiry: previousConfirmedInvalidBeforeExpiry,
        confirmedExpiredWithoutDate: previousConfirmedExpiredWithoutDate,
    }
}

/**
 * Throws when `settings.json` itself is unreadable or malformed JSON
 * (the same throwing contract `updateSettings` already enforces for
 * every write path) rather than treating that the same as "nothing
 * saved yet". A caller showing "not configured" when the hub actually
 * cannot tell what was saved would invite an owner to overwrite a
 * credential that may still be fine, for a problem a token re-save
 * can't fix.
 */
export async function getGithubCredentialStatus(dataDir: string): Promise<GithubCredentialStatus> {
    const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
    return buildStatus(readStored(settings))
}

/**
 * Thrown by {@link setGithubCredential} when its write was discarded
 * because another save, Remove, or recheck committed first. `status`
 * carries whatever is actually stored now, so a caller that wants to show
 * the current truth (rather than just failing) still can — but the point
 * of throwing rather than returning 200 is that a discarded save is not a
 * success: silently returning the *winning* request's status let the
 * *losing* tab believe its own submission had been saved and validated.
 */
export class GithubCredentialConflictError extends Error {
    constructor(public readonly status: GithubCredentialStatus) {
        super('The credential changed while this save was being validated — check the current status and try again.')
        this.name = 'GithubCredentialConflictError'
    }
}

/**
 * Validate `token` against GitHub (slow — a network call, run outside any
 * lock), then persist the result only if the stored credential's revision
 * still matches `revisionAtStart` by the time we get inside the settings
 * lock.
 *
 * `checkGithubToken` describes a fact (“this token is valid until …”) that
 * can go stale while it runs: a concurrent save or Remove can change or
 * clear the credential before this result is ready to write. Without this
 * guard, that write lands anyway and silently resurrects a token someone
 * just removed, or clobbers a token someone just replaced it with — purely
 * because of lock-acquisition order, not request order. A monotonic
 * revision (bumped on every save *and* clear) is the guard, not token-value
 * equality: equality is blind to a first save racing a concurrent clear
 * (undefined -> undefined looks unchanged) and to any mutation that happens
 * to round-trip back to the same token value. If the subject changed
 * underneath us, discard the result instead of writing it.
 *
 * `onDiscard` decides what a discard means to the caller: `'throw'` (an
 * explicit save has no way to tell "my save landed" from "someone else's
 * did" unless the discard case is distinguishable from success — see
 * {@link GithubCredentialConflictError}) or `'return'` (a background
 * recheck has no input to protect; silently reporting current truth is
 * correct there, not a bug to surface).
 */
async function validateAndPersist(
    dataDir: string,
    token: string,
    fetchImpl: FetchLike,
    revisionAtStart: number,
    previousRecord: GithubCredentialPreviousRecord | null,
    onDiscard: 'throw' | 'return'
): Promise<GithubCredentialStatus> {
    const trimmed = token.trim()
    if (!trimmed) throw new Error('Token is required')

    const check = await checkGithubToken(trimmed, fetchImpl, previousRecord)
    // Computed from the SAME (token, previousRecord) pair passed to
    // checkGithubToken above, so the write below constructs one atomic
    // record in one place — there is no separate "and also update these
    // two fields" step for a future change to forget.
    const confirmed = deriveConfirmedState(trimmed, check, previousRecord)
    const settingsFile = getSettingsFile(dataDir)
    let applied = true
    const stored = await updateSettings(settingsFile, (settings) => {
        const current = readStored(settings)
        const currentRevision = current.revision ?? 0
        if (currentRevision !== revisionAtStart) {
            applied = false
            return { settings, result: current, write: false }
        }
        const next: StoredGithubCredential = {
            token: trimmed,
            check,
            revision: currentRevision + 1,
            confirmedExpiresAt: confirmed.confirmedExpiresAt,
            confirmedInvalidBeforeExpiry: confirmed.confirmedInvalidBeforeExpiry,
            confirmedExpiredWithoutDate: confirmed.confirmedExpiredWithoutDate,
        }
        return { settings: { ...settings, githubCredential: next }, result: next }
    })
    const status = buildStatus(stored)
    if (!applied && onDiscard === 'throw') {
        throw new GithubCredentialConflictError(status)
    }
    return status
}

/**
 * Save (or replace) the token, validating it against GitHub before
 * persisting the result. The currently-stored record (if any) is passed
 * through to {@link checkGithubToken} unfiltered — whether a save is really
 * "the same credential, rechecked" or "a fresh replacement" is an identity
 * question that function answers itself; this caller does not special-case
 * it.
 *
 * `expectedRevision` is the revision the CALLER last observed (e.g. the
 * `revision` on the `GithubCredentialStatus` their UI last rendered) — it
 * is required, not optional with a fall-back-to-fresh-read default, on
 * purpose. Re-reading the current revision here instead would answer "did
 * anything change during THIS call's validation window", which is a
 * different (and already-covered, see the revision-mismatch guard inside
 * {@link validateAndPersist}) question from "is the state I'm about to
 * replace the one my caller actually saw". Two tabs that both load an
 * unconfigured form and then both submit, one after the other with no
 * overlap, will both pass a fresh same-call check — only comparing against
 * what each tab's own UI last displayed catches the second one replacing a
 * credential it never rendered. An optional parameter here would make
 * "forgot to pass it" silently equivalent to "skip the check".
 *
 * Throws {@link GithubCredentialConflictError} if `expectedRevision` no
 * longer matches — callers (the PUT route) must map that to a non-2xx
 * response rather than treating it as a plain success.
 *
 * Rejects a revision mismatch immediately, before the (possibly slow)
 * network validation even starts — not just at commit time inside
 * {@link validateAndPersist}. Without this, a request whose claimed
 * revision never matched the stored one at the moment it arrived could
 * still have its own commit-time check pass later: if an unrelated,
 * legitimate concurrent save happens to advance the stored revision to
 * exactly the number this request was (wrongly, from the start) claiming,
 * the two numbers coincidentally line up and this request overwrites a
 * credential it never actually observed. The commit-time check alone
 * can't distinguish "nothing changed since I validated" from "something
 * changed and then something else changed it again to the same number I
 * happened to be claiming" — this early check closes that because a
 * request's claim can only ever coincidentally become true later if it
 * was already false at the start.
 */
export async function setGithubCredential(
    dataDir: string,
    token: string,
    expectedRevision: number,
    fetchImpl: FetchLike = fetch
): Promise<GithubCredentialStatus> {
    const settingsFile = getSettingsFile(dataDir)
    // Throws rather than treating an unreadable settings.json the same as
    // "nothing saved yet" -- otherwise a broken file whose revision reads
    // as the default 0 could pass a same-coincidence revision check and
    // let this call go on to validate against GitHub before the write
    // (inside validateAndPersist, via updateSettings) finally fails on
    // the same unreadable file -- a wasted round-trip for a problem no
    // token can fix.
    const stored = (await readSettingsOrThrow(settingsFile)).githubCredential ?? null
    if ((stored?.revision ?? 0) !== expectedRevision) {
        throw new GithubCredentialConflictError(buildStatus(stored ?? {}))
    }
    return validateAndPersist(dataDir, token, fetchImpl, expectedRevision, stored, 'throw')
}

/**
 * `expectedRevision` is required for the same reason it's required on
 * {@link setGithubCredential}: without it, a tab that loaded the page
 * before another tab replaced the credential would clear whichever record
 * is current under the lock when the owner confirms Remove -- deleting a
 * replacement it never displayed, with no warning. Throws
 * {@link GithubCredentialConflictError} on a stale revision instead of
 * clearing the wrong record, same discard-must-not-read-as-success rule as
 * a discarded save.
 */
export async function clearGithubCredential(dataDir: string, expectedRevision: number): Promise<GithubCredentialStatus> {
    const settingsFile = getSettingsFile(dataDir)
    let applied = true
    // Return the ACTUAL persisted record, not a synthetic empty one: the
    // real revision after a clear is the caller's new baseline for its next
    // `expectedRevision` (see setGithubCredential) -- reporting a fake 0
    // here would make a legitimate follow-up save fail the conflict check
    // it was never actually at risk of.
    const next = await updateSettings(settingsFile, (settings) => {
        const current = readStored(settings)
        const currentRevision = current.revision ?? 0
        if (currentRevision !== expectedRevision) {
            applied = false
            return { settings, result: current, write: false }
        }
        const cleared: StoredGithubCredential = { revision: currentRevision + 1 }
        return { settings: { ...settings, githubCredential: cleared }, result: cleared }
    })
    const status = buildStatus(next)
    if (!applied) {
        throw new GithubCredentialConflictError(status)
    }
    return status
}

/**
 * Re-validate the currently stored token (no-op when none is configured).
 * Same guarded persistence path as {@link setGithubCredential}: if the
 * credential changed or was cleared while this (possibly long-overdue, this
 * runs every 6h) check was in flight, the result is discarded rather than
 * resurrecting stale state.
 */
/**
 * `onDiscard` defaults to `'return'` (silently report current status) for
 * the periodic timer and the startup catch-up check below, which have no
 * caller waiting on a specific answer. The manual "Check now" route is
 * different: a human clicked a button expecting *this* check's own
 * result. If a concurrent write (a save, or another check) commits first
 * and this one's write is discarded, silently returning the WINNING
 * write's status would present someone else's answer as if it were the
 * caller's own fresh check — most dangerously, a scheduled check that
 * just confirmed "Working" could silently paper over a manual check that
 * was busy discovering a revocation. Pass `'throw'` for that caller so
 * the route can map the discard to a conflict instead.
 */
export async function recheckGithubCredential(
    dataDir: string,
    fetchImpl: FetchLike = fetch,
    onDiscard: 'throw' | 'return' = 'return'
): Promise<GithubCredentialStatus | null> {
    const settingsFile = getSettingsFile(dataDir)
    // Throws on an unreadable settings.json, same contract as
    // getGithubCredentialStatus and setGithubCredential -- a genuinely
    // empty githubCredential key after a successful read still correctly
    // returns null below (nothing to recheck); only "couldn't even read
    // the file" is distinguished now.
    const settings = await readSettingsOrThrow(settingsFile)
    const stored = settings.githubCredential ?? null
    const token = stored?.token
    if (!token) return null
    return validateAndPersist(dataDir, token, fetchImpl, stored?.revision ?? 0, stored, onDiscard)
}

/** Expiry drift is the whole point (tiann/hapi#2969) — check well before a fine-grained token's default lifetime lapses. */
export const GITHUB_CREDENTIAL_RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/**
 * `setInterval` only fires its first tick after a full `intervalMs` has
 * elapsed from when it's armed — so a hub that restarts more often than
 * that (a normal daily-driver deploy cadence) could rearm this timer every
 * time without the first tick ever landing, leaving a stale "Working"
 * result on screen indefinitely with no automatic recheck ever actually
 * running. Catch up once at startup instead of waiting for the interval to
 * decide the stored check is already overdue.
 */
export async function runStartupRecheckIfOverdue(
    dataDir: string,
    intervalMs: number,
    fetchImpl: FetchLike = fetch
): Promise<void> {
    try {
        const settingsFile = getSettingsFile(dataDir)
        // Throws on an unreadable file, same as the other read sites in
        // this module -- caught by this function's own try/catch below,
        // same as any other startup-check failure.
        const settings = await readSettingsOrThrow(settingsFile)
        const stored = settings.githubCredential
        if (!stored?.token) return

        const checkedAtMs = stored.check?.checkedAt ? new Date(stored.check.checkedAt).getTime() : 0
        const lastAttemptMs = stored.lastRecheckAttemptAt ? new Date(stored.lastRecheckAttemptAt).getTime() : 0
        const lastActivityMs = Math.max(checkedAtMs, lastAttemptMs)
        const overdue = Number.isNaN(lastActivityMs) || Date.now() - lastActivityMs >= intervalMs
        const expiresAtMs = stored.check?.expiresAt ? new Date(stored.check.expiresAt).getTime() : null
        // Only an expiry that crossed AFTER our last attempt is news worth an
        // immediate check — the same crash-loop floor as `overdue` above,
        // applied to this trigger too. Without the `> lastActivityMs` half,
        // an already-expired token would force a fresh GitHub request on
        // every single restart forever (the exact failure mode the attempt
        // stamp exists to prevent), because "expiry is in the past" stays
        // true no matter how many times we've already attempted since.
        const expiryJustCrossed = expiresAtMs !== null && expiresAtMs > lastActivityMs && expiresAtMs <= Date.now()
        if (!overdue && !expiryJustCrossed) return

        // Stamp the attempt BEFORE the network call. If the hub dies mid-check
        // (network call or the eventual settings write never completes), the
        // next restart still sees a fresh `lastRecheckAttemptAt` and will not
        // consider itself overdue again until a full intervalMs has passed —
        // floors the retry rate regardless of how often the hub restarts.
        await updateSettings(settingsFile, (current) => {
            const currentStored = readStored(current)
            if (currentStored.token !== stored.token) return { settings: current, result: undefined, write: false }
            return {
                settings: {
                    ...current,
                    githubCredential: { ...currentStored, lastRecheckAttemptAt: new Date().toISOString() },
                },
                result: undefined,
            }
        })

        await recheckGithubCredential(dataDir, fetchImpl)
    } catch (error) {
        console.error('[github-credential] startup recheck failed:', error)
    }
}

export function startGithubCredentialRecheckTimer(
    dataDir: string,
    intervalMs: number = GITHUB_CREDENTIAL_RECHECK_INTERVAL_MS
): () => void {
    void runStartupRecheckIfOverdue(dataDir, intervalMs)
    const timer = setInterval(() => {
        recheckGithubCredential(dataDir).catch((error) => {
            console.error('[github-credential] periodic recheck failed:', error)
        })
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
}
