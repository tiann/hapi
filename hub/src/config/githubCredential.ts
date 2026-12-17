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

import { getSettingsFile, readSettings, readSettingsCached, updateSettings, type Settings } from './settings'
import { maskSecret } from './providerCredentials'

const GITHUB_API_BASE = 'https://api.github.com'
const USER_AGENT = 'hapi-hub-github-credential'
const VISIBLE_REPOS_SAMPLE_LIMIT = 20

export type GithubCredentialCheckResult = 'valid' | 'invalid' | 'expired' | 'rate_limited' | 'error'

export interface GithubCredentialCheck {
    result: GithubCredentialCheckResult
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

export interface GithubCredentialStatus {
    configured: boolean
    hint: string | null
    /** True when the token looks like a classic token with broad (e.g. `repo`) access. */
    broadScopeWarning: boolean
    check: GithubCredentialCheck | null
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

async function fetchVisibleRepos(
    token: string,
    fetchImpl: FetchLike
): Promise<{ count: number; sample: string[]; hasMore: boolean } | null> {
    try {
        const response = await fetchImpl(`${GITHUB_API_BASE}/user/repos?per_page=100&sort=full_name`, {
            headers: githubHeaders(token),
        })
        if (!response.ok) return null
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
export async function checkGithubToken(
    token: string,
    fetchImpl: FetchLike = fetch,
    previousRecord: Pick<StoredGithubCredential, 'token' | 'check'> | null = null
): Promise<GithubCredentialCheck> {
    const checkedAt = new Date().toISOString()
    const previousExpiresAt = previousRecord?.token === token ? (previousRecord.check?.expiresAt ?? null) : null

    if (CONTROL_CHAR_PATTERN.test(token)) {
        return {
            result: 'invalid',
            login: null,
            expiresAt: resolveExpiresAt(null, previousExpiresAt),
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
        response = await fetchImpl(`${GITHUB_API_BASE}/user`, { headers: githubHeaders(token) })
    } catch (error) {
        console.error('[github-credential] fetch to GitHub failed:', error)
        return {
            result: 'error',
            login: null,
            expiresAt: resolveExpiresAt(null, previousExpiresAt),
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes: null,
            error: 'Network error contacting GitHub',
            checkedAt,
        }
    }

    const expiresAt = resolveExpiresAt(response.headers.get('github-authentication-token-expiration'), previousExpiresAt)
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
        // "expired" when it was obtained from a check that itself succeeded
        // (result 'valid' or 'expired'). One carried forward through a prior
        // 401, a rate limit, or a network error is provenance-degraded: the
        // clock passing it is not new evidence, whether the earlier check
        // failed for revocation, throttling, or connectivity reasons.
        const messageSaysExpired = message !== null && /expired/i.test(message)
        const previousCheckSucceeded = previousRecord?.token === token
            && (previousRecord.check?.result === 'valid' || previousRecord.check?.result === 'expired')
        const previouslyExpired = previousCheckSucceeded
            && previousExpiresAt !== null
            && new Date(previousExpiresAt).getTime() <= Date.now()
        const expired = messageSaysExpired || previouslyExpired
        return {
            result: expired ? 'expired' : 'invalid',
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
        if (isRateLimited(response, message)) {
            const retryAfter = response.headers.get('retry-after')
            return {
                result: 'rate_limited',
                login: null,
                expiresAt,
                visibleRepoCount: null,
                visibleRepos: [],
                hasMoreRepos: false,
                visibleReposError: null,
                classicScopes,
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
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            visibleReposError: null,
            classicScopes,
            error: message ?? `GitHub returned ${response.status}`,
            checkedAt,
        }
    }

    const body: unknown = await response.json().catch(() => null)
    const login = body && typeof body === 'object' && typeof (body as { login?: unknown }).login === 'string'
        ? (body as { login: string }).login
        : null
    const expired = expiresAt !== null && new Date(expiresAt).getTime() <= Date.now()
    const repos = await fetchVisibleRepos(token, fetchImpl)

    return {
        result: expired ? 'expired' : 'valid',
        login,
        expiresAt,
        visibleRepoCount: repos?.count ?? null,
        visibleRepos: repos?.sample ?? [],
        hasMoreRepos: repos?.hasMore ?? false,
        // Identity succeeded even when the repos probe didn't — distinct
        // from a confirmed zero (fetchVisibleRepos returns a count:0
        // object for that, not null), so this is never set alongside a
        // real repo list.
        visibleReposError: repos === null ? 'Could not check repository visibility — try Check now again shortly.' : null,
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
    }
}

export async function getGithubCredentialStatus(dataDir: string): Promise<GithubCredentialStatus> {
    const settings = await readSettingsCached(getSettingsFile(dataDir))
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
    previousRecord: Pick<StoredGithubCredential, 'token' | 'check'> | null,
    onDiscard: 'throw' | 'return'
): Promise<GithubCredentialStatus> {
    const trimmed = token.trim()
    if (!trimmed) throw new Error('Token is required')

    const check = await checkGithubToken(trimmed, fetchImpl, previousRecord)
    const settingsFile = getSettingsFile(dataDir)
    let applied = true
    const stored = await updateSettings(settingsFile, (settings) => {
        const current = readStored(settings)
        const currentRevision = current.revision ?? 0
        if (currentRevision !== revisionAtStart) {
            applied = false
            return { settings, result: current, write: false }
        }
        const next: StoredGithubCredential = { token: trimmed, check, revision: currentRevision + 1 }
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
 * Throws {@link GithubCredentialConflictError} if a concurrent mutation
 * wins the race — callers (the PUT route) must map that to a non-2xx
 * response rather than treating it as a plain success.
 */
export async function setGithubCredential(
    dataDir: string,
    token: string,
    fetchImpl: FetchLike = fetch
): Promise<GithubCredentialStatus> {
    const settingsFile = getSettingsFile(dataDir)
    const stored = (await readSettings(settingsFile))?.githubCredential ?? null
    return validateAndPersist(dataDir, token, fetchImpl, stored?.revision ?? 0, stored, 'throw')
}

export async function clearGithubCredential(dataDir: string): Promise<GithubCredentialStatus> {
    const settingsFile = getSettingsFile(dataDir)
    await updateSettings(settingsFile, (settings) => {
        const current = readStored(settings)
        const next: StoredGithubCredential = { revision: (current.revision ?? 0) + 1 }
        return { settings: { ...settings, githubCredential: next }, result: undefined }
    })
    return buildStatus({})
}

/**
 * Re-validate the currently stored token (no-op when none is configured).
 * Same guarded persistence path as {@link setGithubCredential}: if the
 * credential changed or was cleared while this (possibly long-overdue, this
 * runs every 6h) check was in flight, the result is discarded rather than
 * resurrecting stale state.
 */
export async function recheckGithubCredential(
    dataDir: string,
    fetchImpl: FetchLike = fetch
): Promise<GithubCredentialStatus | null> {
    const settingsFile = getSettingsFile(dataDir)
    const settings = await readSettings(settingsFile)
    const stored = settings?.githubCredential ?? null
    const token = stored?.token
    if (!token) return null
    return validateAndPersist(dataDir, token, fetchImpl, stored?.revision ?? 0, stored, 'return')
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
        const settings = await readSettings(settingsFile)
        const stored = settings?.githubCredential
        if (!stored?.token) return

        const checkedAtMs = stored.check?.checkedAt ? new Date(stored.check.checkedAt).getTime() : 0
        const lastAttemptMs = stored.lastRecheckAttemptAt ? new Date(stored.lastRecheckAttemptAt).getTime() : 0
        const lastActivityMs = Math.max(checkedAtMs, lastAttemptMs)
        const overdue = Number.isNaN(lastActivityMs) || Date.now() - lastActivityMs >= intervalMs
        const expiryPassed = stored.check?.expiresAt !== undefined
            && stored.check.expiresAt !== null
            && new Date(stored.check.expiresAt).getTime() <= Date.now()
        if (!overdue && !expiryPassed) return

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
