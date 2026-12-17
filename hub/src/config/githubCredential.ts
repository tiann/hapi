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
}

type FetchLike = typeof fetch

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

function parseScopes(header: string | null): string[] | null {
    if (!header) return null
    const scopes = header.split(',').map((scope) => scope.trim()).filter(Boolean)
    return scopes.length > 0 ? scopes : null
}

function isRateLimited(response: Response): boolean {
    if (response.status === 429) return true
    return response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0'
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

/** Validate a token against the GitHub REST API and report what it can see. Never throws. */
export async function checkGithubToken(
    token: string,
    fetchImpl: FetchLike = fetch
): Promise<GithubCredentialCheck> {
    const checkedAt = new Date().toISOString()

    let response: Response
    try {
        response = await fetchImpl(`${GITHUB_API_BASE}/user`, { headers: githubHeaders(token) })
    } catch (error) {
        return {
            result: 'error',
            login: null,
            expiresAt: null,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            classicScopes: null,
            error: error instanceof Error ? error.message : 'Network error contacting GitHub',
            checkedAt,
        }
    }

    const expiresAt = parseExpiration(response.headers.get('github-authentication-token-expiration'))
    const classicScopes = parseScopes(response.headers.get('x-oauth-scopes'))

    if (response.status === 401) {
        const body: unknown = await response.json().catch(() => null)
        const message = body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
            ? (body as { message: string }).message
            : null
        // GitHub answers an actually-expired token with 401 (not a 200 + past
        // expiration header), so "expired" has to be read out of this branch
        // too, not just the success path below.
        const expired = message !== null && /expired/i.test(message)
        return {
            result: expired ? 'expired' : 'invalid',
            login: null,
            expiresAt,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            classicScopes,
            error: message ?? 'GitHub rejected this token (bad credentials)',
            checkedAt,
        }
    }

    if (isRateLimited(response)) {
        return {
            result: 'rate_limited',
            login: null,
            expiresAt,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            classicScopes,
            error: 'GitHub rate-limited this check — try again shortly',
            checkedAt,
        }
    }

    if (!response.ok) {
        const body: unknown = await response.json().catch(() => null)
        const message = body && typeof body === 'object' && typeof (body as { message?: unknown }).message === 'string'
            ? (body as { message: string }).message
            : `GitHub returned ${response.status}`
        return {
            result: 'error',
            login: null,
            expiresAt,
            visibleRepoCount: null,
            visibleRepos: [],
            hasMoreRepos: false,
            classicScopes,
            error: message,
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
 * Validate `token` against GitHub (slow — a network call, run outside any
 * lock), then persist the result only if the stored credential's token still
 * matches `tokenAtStart` by the time we get inside the settings lock.
 *
 * `checkGithubToken` describes a fact (“this token is valid until …”) that
 * can go stale while it runs: a concurrent save or Remove can change or
 * clear the credential before this result is ready to write. Without this
 * guard, that write lands anyway and silently resurrects a token someone
 * just removed, or clobbers a token someone just replaced it with — purely
 * because of lock-acquisition order, not request order. If the subject
 * changed underneath us, discard the result instead of writing it.
 */
async function validateAndPersist(
    dataDir: string,
    token: string,
    fetchImpl: FetchLike,
    tokenAtStart: string | undefined
): Promise<GithubCredentialStatus> {
    const trimmed = token.trim()
    if (!trimmed) throw new Error('Token is required')

    const check = await checkGithubToken(trimmed, fetchImpl)
    const settingsFile = getSettingsFile(dataDir)
    const stored = await updateSettings(settingsFile, (settings) => {
        const current = readStored(settings)
        if (current.token !== tokenAtStart) {
            return { settings, result: current, write: false }
        }
        const next: StoredGithubCredential = { token: trimmed, check }
        return { settings: { ...settings, githubCredential: next }, result: next }
    })
    return buildStatus(stored)
}

/** Save (or replace) the token, validating it against GitHub before persisting the result. */
export async function setGithubCredential(
    dataDir: string,
    token: string,
    fetchImpl: FetchLike = fetch
): Promise<GithubCredentialStatus> {
    const settingsFile = getSettingsFile(dataDir)
    const tokenAtStart = (await readSettings(settingsFile))?.githubCredential?.token
    return validateAndPersist(dataDir, token, fetchImpl, tokenAtStart)
}

export async function clearGithubCredential(dataDir: string): Promise<GithubCredentialStatus> {
    const settingsFile = getSettingsFile(dataDir)
    await updateSettings(settingsFile, (settings) => {
        const { githubCredential: _drop, ...rest } = settings
        return { settings: rest, result: undefined }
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
    const token = settings?.githubCredential?.token
    if (!token) return null
    return validateAndPersist(dataDir, token, fetchImpl, token)
}

/** Expiry drift is the whole point (tiann/hapi#2969) — check well before a fine-grained token's default lifetime lapses. */
export const GITHUB_CREDENTIAL_RECHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

export function startGithubCredentialRecheckTimer(
    dataDir: string,
    intervalMs: number = GITHUB_CREDENTIAL_RECHECK_INTERVAL_MS
): () => void {
    const timer = setInterval(() => {
        recheckGithubCredential(dataDir).catch((error) => {
            console.error('[github-credential] periodic recheck failed:', error)
        })
    }, intervalMs)
    if (typeof timer.unref === 'function') timer.unref()
    return () => clearInterval(timer)
}
