import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    checkGithubToken,
    clearGithubCredential,
    getGithubCredentialStatus,
    GITHUB_CREDENTIAL_RECHECK_INTERVAL_MS,
    GithubCredentialConflictError,
    recheckGithubCredential,
    runStartupRecheckIfOverdue,
    setGithubCredential,
    type GithubCredentialCheck,
    type GithubCredentialCheckResult,
    type GithubCredentialPreviousRecord,
} from './githubCredential'

function makeTempDir(): string {
    return mkdtempSync(join(tmpdir(), 'hapi-github-cred-'))
}

async function currentRevision(dirPath: string): Promise<number> {
    return (await getGithubCredentialStatus(dirPath)).revision
}

/**
 * A previousRecord fixture. By default, `confirmedExpiresAt` is derived the
 * same way {@link deriveConfirmedState} would from a real 'valid'/'expired'
 * check (the common case for most tests) -- but `confirmed` can override
 * either field explicitly, because real records can hold combinations a
 * single check can't produce on its own (e.g. result 'invalid' with a
 * non-null confirmedExpiresAt left over from an EARLIER successful check).
 * That override is exactly what the provenance-survival tests need.
 */
function fakeRecord(
    token: string,
    check: { result: GithubCredentialCheckResult; expiresAt: string | null; classicScopes?: string[] | null },
    confirmed: { confirmedExpiresAt?: string | null; confirmedInvalidBeforeExpiry?: boolean; confirmedExpiredWithoutDate?: boolean } = {}
): GithubCredentialPreviousRecord {
    // Built the same way production code builds it (one discriminated
    // value, not `result` and `expiredReason` as independent fields) so
    // this fixture can't drift out of sync with GithubCredentialCheck's
    // own type and silently construct a combination the real code could
    // never produce.
    const discriminant: { result: 'expired'; expiredReason: 'confirmed' | 'inferred' } | { result: Exclude<GithubCredentialCheckResult, 'expired'>; expiredReason: null } =
        check.result === 'expired' ? { result: 'expired', expiredReason: 'inferred' } : { result: check.result, expiredReason: null }
    const fullCheck: GithubCredentialCheck = {
        login: 'octocat',
        visibleRepoCount: null,
        visibleRepos: [],
        hasMoreRepos: false,
        visibleReposError: null,
        classicScopes: check.classicScopes ?? null,
        error: null,
        checkedAt: new Date(0).toISOString(),
        ...discriminant,
        expiresAt: check.expiresAt,
    }
    const defaultConfirmedExpiresAt = (check.result === 'valid' || check.result === 'expired') ? check.expiresAt : null
    return {
        token,
        check: fullCheck,
        confirmedExpiresAt: confirmed.confirmedExpiresAt !== undefined ? confirmed.confirmedExpiresAt : defaultConfirmedExpiresAt,
        confirmedInvalidBeforeExpiry: confirmed.confirmedInvalidBeforeExpiry ?? false,
        confirmedExpiredWithoutDate: confirmed.confirmedExpiredWithoutDate ?? false,
    }
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
    return new Response(JSON.stringify(body), {
        status: init.status ?? 200,
        headers: { 'content-type': 'application/json', ...init.headers },
    })
}

/** GitHub's expiration header format: 'YYYY-MM-DD HH:MM:SS UTC' (whole seconds, no millis). */
function toGithubExpiryHeader(iso: string): string {
    return new Date(iso).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
}

describe('githubCredential', () => {
    let dir: string | null = null

    afterEach(() => {
        if (dir) {
            rmSync(dir, { recursive: true, force: true })
            dir = null
        }
    })

    describe('checkGithubToken', () => {
        it('reports valid with identity, expiry, and visible repos', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse(
                        { login: 'octocat' },
                        { headers: { 'github-authentication-token-expiration': '2099-01-01 00:00:00 UTC' } }
                    )
                }
                if (href.includes('/user/repos')) {
                    return jsonResponse([{ full_name: 'octocat/hello-world' }, { full_name: 'octocat/other' }])
                }
                throw new Error(`unexpected url ${href}`)
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('valid')
            expect(check.login).toBe('octocat')
            expect(check.expiresAt).toBe(new Date('2099-01-01T00:00:00Z').toISOString())
            expect(check.visibleRepoCount).toBe(2)
            expect(check.visibleRepos).toEqual(['octocat/hello-world', 'octocat/other'])
            expect(check.hasMoreRepos).toBe(false)
            expect(check.error).toBeNull()
        })

        it('bounds both the identity and repository-visibility requests with a deadline — neither may outlast the hub\'s own response to the browser', async () => {
            const seenSignals: Array<AbortSignal | null | undefined> = []
            const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
                seenSignals.push(init?.signal)
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse([{ full_name: 'octocat/hello-world' }])
            }) as unknown as typeof fetch

            await checkGithubToken('token-abc', fetchImpl)

            expect(seenSignals.length).toBe(2)
            for (const signal of seenSignals) {
                expect(signal).toBeInstanceOf(AbortSignal)
            }
        })

        it('reports valid, not expired, when GitHub accepts the request even though its own expiration header is in the past — a successful response is stronger evidence than a stale header', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse(
                        { login: 'octocat' },
                        { headers: { 'github-authentication-token-expiration': '2000-01-01 00:00:00 UTC' } }
                    )
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl)
            // GitHub just accepted this exact request -- a rejection
            // headline would be false. The settings page surfaces the
            // past expiresAt via its own expiryPassedSinceLastCheck
            // display, not via a second, conflicting result classification.
            expect(check.result).toBe('valid')
            expect(check.expiredReason).toBeNull()
            expect(check.expiresAt).toBe(new Date('2000-01-01T00:00:00Z').toISOString())
        })

        it('reports invalid (not error or rate_limited) on 401 — bad credentials is a distinct state', async () => {
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const check = await checkGithubToken('bad-token', fetchImpl)
            expect(check.result).toBe('invalid')
            expect(check.login).toBeNull()
        })

        it('reports expired (not invalid) on 401 when GitHub says so in the body — real expiry is a 401, not a stale 200', async () => {
            const fetchImpl = (async () =>
                jsonResponse({ message: 'This fine-grained personal access token has expired.' }, { status: 401 })
            ) as unknown as typeof fetch
            const check = await checkGithubToken('expired-token', fetchImpl)
            expect(check.result).toBe('expired')
            // GitHub's own words confirmed it -- the strongest provenance.
            expect(check.expiredReason).toBe('confirmed')
        })

        it('reports rate_limited (not invalid) on 403 with zero remaining quota', async () => {
            const fetchImpl = (async () =>
                jsonResponse({ message: 'rate limited' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
            ) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('rate_limited')
        })

        it('reports rate_limited (not a generic connectivity error) on a secondary-limit 403 signalled by Retry-After', async () => {
            // GitHub's secondary/abuse-detection limit is a separate bucket from
            // the primary quota and does not necessarily zero x-ratelimit-remaining.
            const fetchImpl = (async () =>
                jsonResponse({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': '30' } })
            ) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('rate_limited')
        })

        it('reports rate_limited on a secondary-limit 403 identified only by the body message (no Retry-After, remaining not zeroed)', async () => {
            const fetchImpl = (async () =>
                jsonResponse({ message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' }, { status: 403 })
            ) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('rate_limited')
        })

        it('reports error (not invalid) on network failure without echoing raw exception text', async () => {
            // A real exception from a call we handed the token to can embed
            // that token (e.g. Bun's fetch rejects a CR/LF-poisoned header
            // with an error whose message contains the whole header value).
            // The rule is "never persist/return raw exception text from a
            // credential-carrying call", not "only sanitize CR/LF" — so this
            // asserts the generic message even for an unrelated exception.
            const fetchImpl = (async () => {
                throw new Error('ECONNRESET: a message that could, in principle, contain secret-token-abc')
            }) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('error')
            expect(check.error).toBe('Network error contacting GitHub')
        })

        it('preserves a previously confirmed broad-scope flag across a transient network failure — "could not ask" must not read as "confirmed narrow"', async () => {
            const previous = fakeRecord('token-abc', { result: 'valid', expiresAt: null, classicScopes: ['repo'] })

            const fetchImpl = (async () => {
                throw new Error('ECONNRESET')
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl, previous)
            expect(check.result).toBe('error')
            // The broad-scope token is still exactly as broad as it was --
            // only "could not ask this time" happened, not "GitHub confirmed
            // this token no longer has repo scope".
            expect(check.classicScopes).toEqual(['repo'])
        })

        it('does not carry a classic-token scope flag over to a REPLACEMENT token on a network failure', async () => {
            const previous = fakeRecord('token-OLD', { result: 'valid', expiresAt: null, classicScopes: ['repo'] })

            const fetchImpl = (async () => {
                throw new Error('ECONNRESET')
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-NEW', fetchImpl, previous)
            expect(check.classicScopes).toBeNull()
        })

        it('preserves a previously confirmed broad-scope flag across a transient HTTP failure (5xx) that omits X-OAuth-Scopes — a received response with no header is not the same fact as "no broad scope"', async () => {
            const previous = fakeRecord('token-abc', { result: 'valid', expiresAt: null, classicScopes: ['repo'] })
            const fetchImpl = (async () => jsonResponse({ message: 'server error' }, { status: 502 })) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl, previous)
            expect(check.result).toBe('error')
            expect(check.classicScopes).toEqual(['repo'])
        })

        it('preserves a previously confirmed broad-scope flag across a rate-limited (429) response that omits X-OAuth-Scopes', async () => {
            const previous = fakeRecord('token-abc', { result: 'valid', expiresAt: null, classicScopes: ['repo'] })
            const fetchImpl = (async () => jsonResponse({ message: 'rate limited' }, { status: 429 })) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl, previous)
            expect(check.result).toBe('rate_limited')
            expect(check.classicScopes).toEqual(['repo'])
        })

        it('trusts a fresh (even narrower) X-OAuth-Scopes header on a transient HTTP failure over the previously confirmed value — real evidence always wins over a carried-forward guess', async () => {
            const previous = fakeRecord('token-abc', { result: 'valid', expiresAt: null, classicScopes: ['repo'] })
            const fetchImpl = (async () =>
                jsonResponse({ message: 'server error' }, { status: 502, headers: { 'x-oauth-scopes': 'read:user' } })
            ) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl, previous)
            expect(check.classicScopes).toEqual(['read:user'])
        })

        it('reports error, not valid, when a 200 response body never resolves to a usable login — an unreadable identity must not read as confirmed, and must not trigger the repository probe', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({}) // 200, but no `login` field
                throw new Error('must not probe repos for an identity that was never confirmed')
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('error')
            expect(check.login).toBeNull()
            expect(check.visibleRepoCount).toBeNull()
        })

        it('preserves a previously confirmed broad-scope flag when a 200 response never resolves to a usable login and omits X-OAuth-Scopes — this response didn\'t say, same as the rate_limited/5xx case, not GitHub confirming no broad scope', async () => {
            const previous = fakeRecord('token-abc', { result: 'valid', expiresAt: null, classicScopes: ['repo'] })
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({}) // 200, no `login`, no X-OAuth-Scopes header
                throw new Error('must not probe repos for an identity that was never confirmed')
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc', fetchImpl, previous)
            expect(check.result).toBe('error')
            expect(check.classicScopes).toEqual(['repo'])
        })

        it('keeps a secret-bearing exception out of the hub log too, not just the returned error field', async () => {
            const secretToken = 'github_pat_super-secret-abc123'
            const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
            try {
                const fetchImpl = (async () => {
                    throw new Error(`Authorization header rejected: Bearer ${secretToken}`)
                }) as unknown as typeof fetch
                await checkGithubToken(secretToken, fetchImpl)

                expect(errorSpy).toHaveBeenCalled()
                for (const call of errorSpy.mock.calls) {
                    for (const arg of call) {
                        expect(String(arg)).not.toContain(secretToken)
                    }
                }
            } finally {
                errorSpy.mockRestore()
            }
        })

        it('rejects a token containing CR/LF before ever calling fetch — a poisoned header must not reach the network layer', async () => {
            let fetchCalled = false
            const fetchImpl = (async () => {
                fetchCalled = true
                return jsonResponse({ login: 'octocat' })
            }) as unknown as typeof fetch

            const check = await checkGithubToken('token-abc\r\nX-Injected: evil', fetchImpl)
            expect(check.result).toBe('invalid')
            expect(check.error).toBe('Token contains invalid characters')
            expect(fetchCalled).toBe(false)
        })

        it('classifies a generic 401 as invalid (revoked/rotated), not expired, when the confirmed expiry is still in the future', async () => {
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const futureExpiry = new Date(Date.now() + 86_400_000).toISOString()
            const check = await checkGithubToken('revoked-token', fetchImpl, fakeRecord('revoked-token', { result: 'valid', expiresAt: futureExpiry }))
            expect(check.result).toBe('invalid')
        })

        it('classifies a generic 401 as expired (not invalid) when the confirmed expiry is already in the past', async () => {
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const pastExpiry = new Date(Date.now() - 86_400_000).toISOString()
            const check = await checkGithubToken('expired-token', fetchImpl, fakeRecord('expired-token', { result: 'valid', expiresAt: pastExpiry }))
            expect(check.result).toBe('expired')
            expect(check.expiresAt).toBe(pastExpiry)
            // 'Bad credentials' says nothing about expiry -- this is purely
            // the clock-comparison inference, not a GitHub confirmation.
            // That's exactly the ambiguity finding #341 (round 10) named:
            // the hub observed a rejection and a passed expiry, but has no
            // evidence either one CAUSED the other (e.g. a live revocation
            // that happens to postdate the recorded expiry would look
            // identical from here).
            expect(check.expiredReason).toBe('inferred')
        })

        it('a later 401 with no message and no date evidence does not discard a confirmed-but-dateless expiry — GitHub already told us this token is expired, a weaker follow-up rejection must not downgrade that to "invalid"', async () => {
            // confirmedExpiresAt is a date-or-nothing field: "confirmed
            // expired, no date header" and "no evidence at all" both
            // collapse to null there, so confirmedExpiredWithoutDate is the
            // only place that first fact survives. Without it, this second
            // check -- a generic 401 with nothing to go on -- would fall
            // through to 'invalid' and silently erase GitHub's own earlier
            // confirmation.
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const previous = fakeRecord(
                'expired-token',
                { result: 'expired', expiresAt: null },
                { confirmedExpiresAt: null, confirmedExpiredWithoutDate: true }
            )
            const check = await checkGithubToken('expired-token', fetchImpl, previous)
            expect(check.result).toBe('expired')
            expect(check.expiredReason).toBe('confirmed')
            expect(check.expiresAt).toBeNull()
        })

        it('ASYMMETRY 1: a confirmed pre-expiry revocation keeps winning even after the clock later passes the (by-then-irrelevant) once-future expiry — no new evidence arrived', async () => {
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const nowPastExpiry = new Date(Date.now() - 1000).toISOString()
            // Simulates the record a prior 401-while-still-future cycle would have
            // left behind: confirmedInvalidBeforeExpiry is sticky from that
            // diagnosis, and confirmedExpiresAt is the same date, now elapsed.
            const check = await checkGithubToken(
                'revoked-token',
                fetchImpl,
                fakeRecord('revoked-token', { result: 'invalid', expiresAt: nowPastExpiry }, {
                    confirmedExpiresAt: nowPastExpiry,
                    confirmedInvalidBeforeExpiry: true,
                })
            )
            expect(check.result).toBe('invalid')
        })

        it('ASYMMETRY 2: a confirmed expiry survives an intervening transient (rate_limited/error) check and still correctly licenses "expired" once elapsed — the opposite failure mode from asymmetry 1, and the one finding round 4 fixed', async () => {
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const pastExpiry = new Date(Date.now() - 1000).toISOString()
            // The MOST RECENT check before this one was transient (not another
            // success), but confirmedExpiresAt was never degraded by it.
            const fromRateLimited = await checkGithubToken(
                'token-x', fetchImpl,
                fakeRecord('token-x', { result: 'rate_limited', expiresAt: null }, { confirmedExpiresAt: pastExpiry })
            )
            expect(fromRateLimited.result).toBe('expired')
            const fromError = await checkGithubToken(
                'token-y', fetchImpl,
                fakeRecord('token-y', { result: 'error', expiresAt: null }, { confirmedExpiresAt: pastExpiry })
            )
            expect(fromError.result).toBe('expired')
        })

        it('ignores the previous record\'s confirmed expiry when it belongs to a DIFFERENT token — identity is checked inside checkGithubToken itself', async () => {
            const fetchImpl = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const pastExpiry = new Date(Date.now() - 86_400_000).toISOString()
            // The previous record's expiry belongs to 'old-token', not the
            // token actually being checked here.
            const check = await checkGithubToken('different-token', fetchImpl, fakeRecord('old-token', { result: 'valid', expiresAt: pastExpiry }))
            expect(check.result).toBe('invalid')
            expect(check.expiresAt).toBeNull()
        })

        it('captures classic X-OAuth-Scopes for the broad-scope warning', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse({ login: 'octocat' }, { headers: { 'x-oauth-scopes': 'repo, gist' } })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.classicScopes).toEqual(['repo', 'gist'])
        })

        it('still reports identity/expiry when the repo list probe fails, but explains why with visibleReposError (distinct from a confirmed zero)', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse({ message: 'forbidden' }, { status: 403 })
            }) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('valid')
            expect(check.visibleRepoCount).toBeNull()
            expect(check.visibleReposError).not.toBeNull()
        })

        it('does not set visibleReposError when the repo probe genuinely returns zero repositories', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse([])
            }) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.visibleRepoCount).toBe(0)
            expect(check.visibleReposError).toBeNull()
        })

        it('reports the repo probe\'s rate-limit deadline, not a generic "try again shortly" that invites an immediate retry the rate limit would only extend', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse({ message: 'rate limited' }, { status: 429, headers: { 'retry-after': '120' } })
            }) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('valid')
            expect(check.login).toBe('octocat')
            expect(check.visibleRepoCount).toBeNull()
            expect(check.visibleReposError).toMatch(/120/)
            expect(check.visibleReposError).not.toMatch(/try .*again shortly/i)
        })

        it('also recognizes a secondary rate limit on the repo probe signalled only by the response body -- no retry-after header, no zeroed x-ratelimit-remaining', async () => {
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
            }) as unknown as typeof fetch
            const check = await checkGithubToken('token-abc', fetchImpl)
            expect(check.result).toBe('valid')
            expect(check.visibleRepoCount).toBeNull()
            expect(check.visibleReposError).not.toMatch(/try .*again shortly/i)
        })

        it('preserves a previously known expiry across a transient network failure instead of erasing it', async () => {
            const fetchImpl = (async () => {
                throw new Error('ECONNRESET')
            }) as unknown as typeof fetch
            const pastExpiry = new Date(Date.now() - 86_400_000).toISOString()
            const check = await checkGithubToken('token-abc', fetchImpl, fakeRecord('token-abc', { result: 'valid', expiresAt: pastExpiry }))
            expect(check.result).toBe('error')
            expect(check.expiresAt).toBe(pastExpiry)
        })
    })

    describe('persistence', () => {
        it('returns not-configured status when nothing is saved', async () => {
            dir = makeTempDir()
            const status = await getGithubCredentialStatus(dir)
            expect(status).toEqual({ configured: false, hint: null, broadScopeWarning: false, check: null, confirmedExpiresAt: null, revision: 0 })
        })

        it('throws, rather than reporting not-configured, when settings.json is malformed — the hub cannot tell "nothing saved" from "cannot read what was saved"', async () => {
            dir = makeTempDir()
            writeFileSync(join(dir, 'settings.json'), '{ not valid json')

            await expect(getGithubCredentialStatus(dir)).rejects.toThrow(/cannot read/i)
        })

        it('throws, rather than reporting not-configured, when the settings DIRECTORY is inaccessible — existsSync returns false for that too, which used to read identically to "never written yet"', async () => {
            dir = makeTempDir()
            writeFileSync(join(dir, 'settings.json'), JSON.stringify({ githubCredential: { token: 'github_pat_abc', revision: 1 } }))
            // Strip the directory's own execute/traverse bit (not the
            // file's) -- `stat`/`existsSync` on a path through a
            // non-traversable directory can't resolve at all and returns
            // false, which the pre-fix code read as "nothing saved yet".
            // Removing read permission on the FILE itself doesn't reach
            // this bug: `readFile` still fails, but through the SAME
            // catch block the malformed-JSON case already used.
            chmodSync(dir, 0o000)

            try {
                // On a root-run test process this chmod is a no-op (root
                // bypasses directory permissions), in which case this
                // assertion would be testing nothing -- skip rather than
                // false-pass.
                if (process.getuid?.() === 0) return
                await expect(getGithubCredentialStatus(dir)).rejects.toThrow(/cannot read/i)
            } finally {
                chmodSync(dir, 0o755)
            }
        })

        it('a save throws on malformed settings.json instead of wasting a GitHub call against a file it cannot write back to', async () => {
            dir = makeTempDir()
            writeFileSync(join(dir, 'settings.json'), '{ not valid json')

            let fetchCalled = false
            const fetchImpl = (async () => {
                fetchCalled = true
                return jsonResponse({ login: 'octocat' })
            }) as unknown as typeof fetch

            await expect(setGithubCredential(dir, 'token-abc', 0, fetchImpl)).rejects.toThrow(/cannot read/i)
            expect(fetchCalled).toBe(false)
        })

        it('a recheck throws on malformed settings.json instead of silently no-oping as if nothing were configured', async () => {
            dir = makeTempDir()
            writeFileSync(join(dir, 'settings.json'), '{ not valid json')

            await expect(recheckGithubCredential(dir)).rejects.toThrow(/cannot read/i)
        })

        it('validates before persisting and masks the stored token', async () => {
            dir = makeTempDir()
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse([{ full_name: 'octocat/hello-world' }])
            }) as unknown as typeof fetch

            const status = await setGithubCredential(dir, 'github_pat_abcdef1234', 0, fetchImpl)
            expect(status.configured).toBe(true)
            expect(status.hint).toBe('••••1234')
            expect(status.check?.result).toBe('valid')
            expect(status.check?.login).toBe('octocat')
            expect(status.revision).toBe(1)

            // Persisted settings.json never stores the plaintext hint-visible shape raw to callers.
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBe('github_pat_abcdef1234')
        })

        it('surfaces a broad-scope warning for a classic token with repo scope', async () => {
            dir = makeTempDir()
            const fetchImpl = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' }, { headers: { 'x-oauth-scopes': 'repo' } })
                return jsonResponse([])
            }) as unknown as typeof fetch

            const status = await setGithubCredential(dir, 'ghp_classictoken', 0, fetchImpl)
            expect(status.broadScopeWarning).toBe(true)
        })

        it('rejects an empty token without writing settings', async () => {
            dir = makeTempDir()
            await expect(setGithubCredential(dir, '   ', 0)).rejects.toThrow('Token is required')
        })

        it('clears the stored credential back to not-configured, and reports the REAL persisted revision (not a synthetic 0) so a follow-up save\'s conflict check isn\'t fooled', async () => {
            dir = makeTempDir()
            const fetchImpl = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, fetchImpl)

            const status = await clearGithubCredential(dir, 1)
            expect(status.configured).toBe(false)
            expect(status.hint).toBeNull()
            expect(status.broadScopeWarning).toBe(false)
            expect(status.check).toBeNull()
            expect(status.revision).toBe(2)

            // The revision marker survives the clear (so a later race can detect
            // "something happened" even though the token round-trips to undefined)
            // but no token/check content does.
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBeUndefined()
            expect(onDisk.githubCredential.check).toBeUndefined()
            expect(onDisk.githubCredential.revision).toBe(2)

            // And the follow-up save a real client would now make, using the
            // revision clearGithubCredential just reported, must succeed.
            await setGithubCredential(dir, 'new-token', status.revision, fetchImpl)
        })

        it('a stale tab confirming Remove gets a conflict instead of deleting a replacement credential it never saw', async () => {
            dir = makeTempDir()
            const fetchImpl = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-A', 0, fetchImpl)
            // Tab 1 loaded the page here and still believes the revision is 1.
            const staleRevisionTab1SawEarlier = await currentRevision(dir)

            // Tab 2 replaces the credential (revision 1 -> 2) before tab 1
            // confirms Remove.
            await setGithubCredential(dir, 'token-B', staleRevisionTab1SawEarlier, fetchImpl)

            let caught: unknown = null
            try {
                await clearGithubCredential(dir, staleRevisionTab1SawEarlier)
            } catch (error) {
                caught = error
            }

            expect(caught).toBeInstanceOf(GithubCredentialConflictError)
            expect((caught as GithubCredentialConflictError).status.configured).toBe(true)
            // token-B must survive -- tab 1's stale Remove must not have cleared it.
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBe('token-B')
        })

        it('does not carry a stored expiry over to a REPLACEMENT token on a generic 401 — only a recheck of the same token may reuse it', async () => {
            dir = makeTempDir()
            const expiredFetch = (async () =>
                jsonResponse(
                    { login: 'octocat' },
                    { headers: { 'github-authentication-token-expiration': '2000-01-01 00:00:00 UTC' } }
                )
            ) as unknown as typeof fetch
            const seeded = await setGithubCredential(dir, 'token-old-expired', 0, expiredFetch)

            // Swap in a different token that happens to be revoked/mistyped —
            // a generic 401 with no expiry wording of its own.
            const revokedFetch = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const status = await setGithubCredential(dir, 'token-new-revoked', seeded.revision, revokedFetch)

            expect(status.check?.result).toBe('invalid')
        })

        it('recheck is a no-op returning null when nothing is configured', async () => {
            dir = makeTempDir()
            const result = await recheckGithubCredential(dir)
            expect(result).toBeNull()
        })

        it('recheck re-validates the stored token and updates drifted state (e.g. a newly stale recorded expiry on an otherwise-accepted request)', async () => {
            dir = makeTempDir()
            const validFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse(
                        { login: 'octocat' },
                        { headers: { 'github-authentication-token-expiration': '2099-01-01 00:00:00 UTC' } }
                    )
                }
                return jsonResponse([])
            }) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, validFetch)

            const expiredFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse(
                        { login: 'octocat' },
                        { headers: { 'github-authentication-token-expiration': '2000-01-01 00:00:00 UTC' } }
                    )
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            const status = await recheckGithubCredential(dir, expiredFetch)
            // GitHub still accepted this exact request, so 'valid' is
            // correct -- the stale recorded expiry surfaces through the
            // settings page's own clock comparison, not a second result
            // classification that would otherwise contradict the 2xx.
            expect(status?.check?.result).toBe('valid')
            expect(status?.check?.expiresAt).toBe(new Date('2000-01-01T00:00:00Z').toISOString())
            expect(status?.configured).toBe(true)
        })

        it('persists confirmedExpiredWithoutDate through a real save+recheck round trip, so a later weaker 401 still reports expired rather than invalid', async () => {
            dir = makeTempDir()
            const explicitlyExpiredFetch = (async () =>
                jsonResponse({ message: 'This fine-grained personal access token has expired.' }, { status: 401 })
            ) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, explicitlyExpiredFetch)

            // A second, weaker 401 with neither its own "expired" message nor
            // any date evidence -- on its own this would be indistinguishable
            // from a plain revocation. Only the persisted
            // confirmedExpiredWithoutDate flag (written by validateAndPersist,
            // read back by checkGithubToken) tells the two apart.
            const genericUnauthorizedFetch = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const status = await recheckGithubCredential(dir, genericUnauthorizedFetch)
            expect(status?.check?.result).toBe('expired')
            expect(status?.check?.expiredReason).toBe('confirmed')
        })

        it('persists confirmedExpiredWithoutDate even when a STALE carried-forward date is also present on the confirming check -- the date being carried, not fresh, must not suppress the confirmation', async () => {
            dir = makeTempDir()
            const futureExpiry = new Date(Date.now() + 86_400_000).toISOString()
            // Establishes a confirmedExpiresAt that is still in the future --
            // confirmedExpiryHasPassed alone would stay false for the rest of
            // this test, so a correct result has to come from
            // confirmedExpiredWithoutDate, not from the date-based fallback.
            const validFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse({ login: 'octocat' }, { headers: { 'github-authentication-token-expiration': toGithubExpiryHeader(futureExpiry) } })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, validFetch)

            // GitHub's own message confirms expiry, but sends no fresh date
            // header this time -- resolveExpiresAt carries the OLD future
            // date forward, so this check's own expiresAt is non-null despite
            // being a genuinely dateless confirmation. A version of
            // confirmedExpiredWithoutDate gated on "expiresAt === null" would
            // miss this and stay false.
            const explicitlyExpiredFetch = (async () =>
                jsonResponse({ message: 'This fine-grained personal access token has expired.' }, { status: 401 })
            ) as unknown as typeof fetch
            await recheckGithubCredential(dir, explicitlyExpiredFetch)

            // A later 401 with no message and no fresh date -- the carried
            // date is still in the future, so confirmedExpiryHasPassed is
            // false and cannot explain a correct "expired" result on its
            // own. Only confirmedExpiredWithoutDate can.
            const genericUnauthorizedFetch = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const status = await recheckGithubCredential(dir, genericUnauthorizedFetch)
            expect(status?.check?.result).toBe('expired')
            expect(status?.check?.expiredReason).toBe('confirmed')
        })

        it('does not let a rate-limited response\'s display-only expiry header get promoted to confirmedExpiresAt by a later successful check with no header of its own', async () => {
            dir = makeTempDir()
            // No expiry header at all on the first successful check -- a
            // classic PAT without one set, or simply a response that never
            // sent one. confirmedExpiresAt starts (and stays, through this
            // step) null.
            const validFetchNoHeader = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                return jsonResponse([])
            }) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, validFetchNoHeader)

            // A rate-limited response that (unusually, but possible -- e.g. a
            // caching edge) DOES carry a fresh expiry header. This is real
            // data worth DISPLAYING, but it came from a check that did not
            // itself succeed, so it must never become confirmed evidence.
            const spuriousExpiry = new Date(Date.now() + 86_400_000).toISOString().slice(0, 19) + '.000Z'
            const rateLimitedWithHeader = (async () =>
                jsonResponse(
                    { message: 'rate limited' },
                    { status: 403, headers: { 'x-ratelimit-remaining': '0', 'github-authentication-token-expiration': toGithubExpiryHeader(spuriousExpiry) } }
                )
            ) as unknown as typeof fetch
            const rateLimitedStatus = await recheckGithubCredential(dir, rateLimitedWithHeader)
            expect(rateLimitedStatus?.check?.result).toBe('rate_limited')
            // Displayed, because it's real data from this exact response.
            expect(rateLimitedStatus?.check?.expiresAt).toBe(spuriousExpiry)

            // A genuinely successful check, but THIS response has no header
            // of its own. Before the fix, resolveExpiresAt's fallback was
            // the previous check's DISPLAYED expiresAt (the rate-limited
            // response's spurious header) -- laundering it into
            // confirmedExpiresAt the moment this 'valid' result landed.
            const status = await recheckGithubCredential(dir, validFetchNoHeader)
            expect(status?.check?.result).toBe('valid')
            expect(status?.check?.expiresAt).toBeNull()

            // Prove it didn't just fail to display -- prove it was never
            // confirmed, by sending a later generic 401 with no evidence of
            // its own. If the spurious date had been confirmed, this would
            // incorrectly infer 'expired' (the date is in the future, so it
            // can't reach that state) instead of 'invalid'.
            const genericUnauthorizedFetch = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const finalStatus = await recheckGithubCredential(dir, genericUnauthorizedFetch)
            expect(finalStatus?.check?.result).toBe('invalid')
        })

        it('does not let an inferred-expiry 401\'s own fresh (but unconfirmed) date header get promoted to confirmedExpiresAt -- a later 401 with no header must not flip back to invalid because an earlier rejection happened to include a header', async () => {
            dir = makeTempDir()
            const pastExpiry = new Date(Date.now() - 86_400_000).toISOString()
            const validFetchPastHeader = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    return jsonResponse({ login: 'octocat' }, { headers: { 'github-authentication-token-expiration': toGithubExpiryHeader(pastExpiry) } })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, validFetchPastHeader)

            // Generic 401 (no "expired" wording) -- confirmedExpiryHasPassed
            // fires since the confirmed date is already past, so this
            // correctly infers 'expired'. But GitHub also sent a FRESH
            // header on this exact (rejected) response, with a DIFFERENT,
            // future date -- real data, but from a check that did not
            // itself succeed, and not GitHub's own "expired" confirmation
            // either (expiredReason stays 'inferred').
            const futureExpiry = new Date(Date.now() + 86_400_000).toISOString()
            const inferredExpiredFetchWithHeader = (async () =>
                jsonResponse({ message: 'Bad credentials' }, { status: 401, headers: { 'github-authentication-token-expiration': toGithubExpiryHeader(futureExpiry) } })
            ) as unknown as typeof fetch
            const inferredStatus = await recheckGithubCredential(dir, inferredExpiredFetchWithHeader)
            expect(inferredStatus?.check?.result).toBe('expired')
            expect(inferredStatus?.check?.expiredReason).toBe('inferred')

            // A later 401 with no header at all. If the previous inferred
            // check's fresh-but-unconfirmed future date had been promoted
            // to confirmedExpiresAt, confirmedExpiryHasPassed would now be
            // FALSE (that date hasn't happened yet) and this would
            // incorrectly fall to 'invalid'.
            const genericUnauthorizedFetch2 = (async () => jsonResponse({ message: 'Bad credentials' }, { status: 401 })) as unknown as typeof fetch
            const finalStatus2 = await recheckGithubCredential(dir, genericUnauthorizedFetch2)
            expect(finalStatus2?.check?.result).toBe('expired')
            expect(finalStatus2?.check?.expiredReason).toBe('inferred')
        })

        it('recheck discards its result instead of resurrecting a credential cleared while the check was in flight', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'github_pat_abcdef1234', 0, seedFetch)

            const raceFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    // A concurrent Remove lands while this recheck's network
                    // validation is still in flight.
                    await clearGithubCredential(dir as string, await currentRevision(dir as string))
                    return jsonResponse({ login: 'octocat' })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            const status = await recheckGithubCredential(dir, raceFetch)
            expect(status?.configured).toBe(false)
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBeUndefined()
        })

        it('recheck discards its result instead of clobbering a token saved while the check was in flight', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-A', 0, seedFetch)

            const raceFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    // A concurrent save replaces token-A with token-B while
                    // this recheck of token-A is still validating. This is a
                    // legitimate concurrent save, not a stale-client replay,
                    // so it supplies the real current revision.
                    await setGithubCredential(dir as string, 'token-B', await currentRevision(dir as string), seedFetch)
                    return jsonResponse({ login: 'octocat-stale' })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            await recheckGithubCredential(dir, raceFetch)

            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBe('token-B')
        })

        it('a manual recheck (onDiscard: "throw") throws a conflict instead of silently reporting a concurrent write\'s result as its own — a human waiting on THIS check must not be shown someone else\'s answer', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-A', 0, seedFetch)

            const raceFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    // A scheduled check of the same credential commits
                    // while this manual "Check now" is still validating --
                    // reporting the scheduled check's "Working" as if it
                    // were the manual check's own answer would hide the
                    // very thing the owner clicked the button to find out.
                    await setGithubCredential(dir as string, 'token-A', await currentRevision(dir as string), seedFetch)
                    return jsonResponse({ message: 'Bad credentials' }, { status: 401 })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            let caught: unknown = null
            try {
                await recheckGithubCredential(dir, raceFetch, 'throw')
            } catch (error) {
                caught = error
            }

            expect(caught).toBeInstanceOf(GithubCredentialConflictError)
            // The scheduled check's result (still "Working") must be what
            // a background caller would see -- this isn't about data
            // correctness, only about the manual caller not being told
            // it's their own answer.
            expect((caught as GithubCredentialConflictError).status.check?.result).toBe('valid')
        })

        it('an explicit save throws a conflict instead of resurrecting over a Remove that lands mid-validation — a discarded save must not read as success', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-A', 0, seedFetch)
            const revBeforeRace = await currentRevision(dir)

            const raceFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    // A concurrent Remove lands while this save's validation
                    // of the replacement token-B is still in flight.
                    await clearGithubCredential(dir as string, revBeforeRace)
                    return jsonResponse({ login: 'octocat' })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            let caught: unknown = null
            try {
                await setGithubCredential(dir, 'token-B', revBeforeRace, raceFetch)
            } catch (error) {
                caught = error
            }
            expect(caught).toBeInstanceOf(GithubCredentialConflictError)
            expect((caught as GithubCredentialConflictError).status.configured).toBe(false)
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBeUndefined()
        })

        it('a FIRST save throws a conflict instead of resurrecting over a Remove that completes mid-validation — token equality alone cannot catch this (undefined -> undefined looks unchanged)', async () => {
            dir = makeTempDir()
            let cleared = false
            const raceFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    // Nothing was ever saved, so a concurrent Remove here still
                    // leaves the stored token at `undefined` — identical to what
                    // it was before this save started. A guard that only compares
                    // token values would see "no change" and write anyway.
                    await clearGithubCredential(dir as string, 0)
                    cleared = true
                    return jsonResponse({ login: 'octocat' })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            let caught: unknown = null
            try {
                await setGithubCredential(dir, 'token-first', 0, raceFetch)
            } catch (error) {
                caught = error
            }
            expect(cleared).toBe(true)
            expect(caught).toBeInstanceOf(GithubCredentialConflictError)
            expect((caught as GithubCredentialConflictError).status.configured).toBe(false)
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBeUndefined()
        })

        it('a stale expectedRevision is rejected even with no in-flight overlap at all — a second tab holding an earlier belief must not silently win', async () => {
            dir = makeTempDir()
            // Two tabs both load the page while nothing is configured yet, so
            // both capture expectedRevision=0. Tab A saves first, sequentially,
            // completing fully (0 -> 1) before tab B ever starts its own save.
            // There is no overlapping network call to race here -- the only
            // thing wrong is that tab B's belief about the revision is stale.
            const fetchA = (async () => jsonResponse({ login: 'tab-a-user' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-from-tab-a', 0, fetchA)

            const fetchB = (async () => jsonResponse({ login: 'tab-b-user' })) as unknown as typeof fetch
            let caught: unknown = null
            try {
                await setGithubCredential(dir, 'token-from-tab-b', 0, fetchB)
            } catch (error) {
                caught = error
            }

            expect(caught).toBeInstanceOf(GithubCredentialConflictError)
            expect((caught as GithubCredentialConflictError).status.configured).toBe(true)
            expect((caught as GithubCredentialConflictError).status.revision).toBe(1)

            // Tab A's save must still be the one on disk -- tab B's stale
            // belief must not have overwritten it.
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBe('token-from-tab-a')
        })

        it('rejects a revision that is already wrong before validation ever starts — a request whose claim is false from the start must not get a second chance to coincidentally become true', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-A', 0, seedFetch) // revision 0 -> 1

            // Disk is at revision 1. This request claims 2 -- a revision it
            // could never have legitimately observed (revisions only ever
            // increase by exactly 1 per write). Without an early check, this
            // would still start (and pay for) a GitHub validation, and if an
            // unrelated concurrent save happened to land on exactly 2 before
            // this request's own commit check ran, the numbers would
            // coincidentally match and this request would overwrite a
            // credential it never observed. The fix rejects it immediately,
            // before any network call, closing that window entirely.
            let fetchCalled = false
            const fetchImpl = (async () => {
                fetchCalled = true
                return jsonResponse({ login: 'octocat' })
            }) as unknown as typeof fetch

            let caught: unknown = null
            try {
                await setGithubCredential(dir, 'token-B', 2, fetchImpl)
            } catch (error) {
                caught = error
            }

            expect(caught).toBeInstanceOf(GithubCredentialConflictError)
            expect((caught as GithubCredentialConflictError).status.revision).toBe(1)
            expect(fetchCalled).toBe(false)

            // token-A must still be on disk.
            const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
            expect(onDisk.githubCredential.token).toBe('token-A')
        })

        it('a discarded save throws, while a discarded recheck still just returns current status — callers with no input to protect are not forced into error handling', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-A', 0, seedFetch)

            const raceFetch = (async (url: string | URL) => {
                const href = url.toString()
                if (href.endsWith('/user')) {
                    // A concurrent save replaces token-A with token-B while
                    // this recheck of token-A is still validating. Legitimate
                    // concurrent save, so it supplies the real current revision.
                    await setGithubCredential(dir as string, 'token-B', await currentRevision(dir as string), seedFetch)
                    return jsonResponse({ login: 'octocat-stale' })
                }
                return jsonResponse([])
            }) as unknown as typeof fetch

            const status = await recheckGithubCredential(dir, raceFetch)
            expect(status?.configured).toBe(true)
        })

        it('never reads or mixes in GITHUB_TOKEN/GH_TOKEN — every call is authorized with exactly the settings-stored token', async () => {
            dir = makeTempDir()
            const previousGithubToken = process.env.GITHUB_TOKEN
            const previousGhToken = process.env.GH_TOKEN
            process.env.GITHUB_TOKEN = 'env-token-must-be-ignored'
            process.env.GH_TOKEN = 'env-token-must-be-ignored'
            try {
                const seenAuthHeaders: string[] = []
                const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
                    const headers = init?.headers as Record<string, string> | undefined
                    seenAuthHeaders.push(headers?.Authorization ?? '')
                    const href = url.toString()
                    if (href.endsWith('/user')) return jsonResponse({ login: 'octocat' })
                    return jsonResponse([])
                }) as unknown as typeof fetch

                await setGithubCredential(dir, 'settings-token', 0, fetchImpl)

                expect(seenAuthHeaders.length).toBeGreaterThan(0)
                for (const header of seenAuthHeaders) {
                    expect(header).toBe('Bearer settings-token')
                }
            } finally {
                if (previousGithubToken === undefined) delete process.env.GITHUB_TOKEN
                else process.env.GITHUB_TOKEN = previousGithubToken
                if (previousGhToken === undefined) delete process.env.GH_TOKEN
                else process.env.GH_TOKEN = previousGhToken
            }
        })
    })

    describe('runStartupRecheckIfOverdue', () => {
        function backdateCheckedAt(dirPath: string, iso: string): void {
            const settingsPath = join(dirPath, 'settings.json')
            const onDisk = JSON.parse(readFileSync(settingsPath, 'utf8'))
            onDisk.githubCredential.check.checkedAt = iso
            writeFileSync(settingsPath, JSON.stringify(onDisk))
        }

        it('is a no-op when nothing is configured', async () => {
            dir = makeTempDir()
            const fetchImpl = (async () => {
                throw new Error('must not be called')
            }) as unknown as typeof fetch
            await runStartupRecheckIfOverdue(dir, 1000, fetchImpl)
            const status = await getGithubCredentialStatus(dir)
            expect(status.configured).toBe(false)
        })

        it('runs an immediate recheck when the stored check is already overdue for the interval', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-a', 0, seedFetch)
            backdateCheckedAt(dir, new Date(0).toISOString())

            let calls = 0
            const countingFetch = (async () => {
                calls += 1
                return jsonResponse({ login: 'octocat' })
            }) as unknown as typeof fetch

            await runStartupRecheckIfOverdue(dir, 1000, countingFetch)
            expect(calls).toBeGreaterThan(0)
        })

        it('does not recheck when the stored check is recent and the expiry has not passed', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-a', 0, seedFetch)

            let calls = 0
            const countingFetch = (async () => {
                calls += 1
                return jsonResponse({ login: 'octocat' })
            }) as unknown as typeof fetch

            await runStartupRecheckIfOverdue(dir, GITHUB_CREDENTIAL_RECHECK_INTERVAL_MS, countingFetch)
            expect(calls).toBe(0)
        })

        it('two rapid startup attempts produce only one check — the attempt stamp floors the retry rate even across a simulated crash-restart loop', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-a', 0, seedFetch)
            backdateCheckedAt(dir, new Date(0).toISOString())

            // Count /user hits specifically -- one check also calls /user/repos,
            // so counting every fetch invocation would overstate the number of
            // *checks* performed.
            let userCalls = 0
            const countingFetch = (async (url: string | URL) => {
                if (url.toString().endsWith('/user')) userCalls += 1
                return jsonResponse({ login: 'octocat' })
            }) as unknown as typeof fetch

            // Simulates two hub restarts in quick succession, each independently
            // deciding whether a startup recheck is overdue.
            await runStartupRecheckIfOverdue(dir, 60_000, countingFetch)
            await runStartupRecheckIfOverdue(dir, 60_000, countingFetch)
            expect(userCalls).toBe(1)
        })

        it('stamps the attempt even when the check itself fails, so a persistently-failing token does not retry faster than the interval', async () => {
            dir = makeTempDir()
            const seedFetch = (async () => jsonResponse({ login: 'octocat' })) as unknown as typeof fetch
            await setGithubCredential(dir, 'token-a', 0, seedFetch)
            backdateCheckedAt(dir, new Date(0).toISOString())

            let calls = 0
            const failingFetch = (async () => {
                calls += 1
                throw new Error('ECONNRESET')
            }) as unknown as typeof fetch

            await runStartupRecheckIfOverdue(dir, 60_000, failingFetch)
            await runStartupRecheckIfOverdue(dir, 60_000, failingFetch)
            expect(calls).toBe(1)
        })
    })
})
