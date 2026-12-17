import { describe, expect, it } from 'bun:test'
import type { Session } from '@hapi/protocol/types'
import {
    AUTO_RESOLVED_REASON_PREFIX,
    BLOCKER_RESOLUTION_CHECK_INTERVAL_MS,
    BLOCKER_RESOLUTION_MAX_PER_TICK,
    BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS,
    buildAutoResolvedReason,
    checkBlockerReference,
    createBlockerResolutionSweepState,
    createGithubIssueFetcher,
    evaluateBlockedSession,
    isBlockerResolutionEnabled,
    listBlockerResolutionCandidates,
    resolveGithubBlocker,
    resolveSessionBlocker,
    runBlockerResolutionSweep,
    sessionStillHasBlocker,
    type BlockerClearance,
    type BlockerResolutionDeps,
    type GithubIssueFetchResult
} from './blockerResolution'

const NOW = 1_700_000_000_000

function session(overrides: Partial<Session> = {}): Session {
    return {
        id: 'sid-blocked',
        namespace: 'default',
        seq: 0,
        createdAt: NOW - 60_000,
        updatedAt: NOW - 60_000,
        active: false,
        activeAt: NOW - 60_000,
        metadata: { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: NOW - 60_000,
        lastNotify: {
            status: 'blocked',
            at: NOW - 30_000,
            note: 'Waiting on upstream PR tiann/hapi#987'
        },
        ...overrides
    } as Session
}

function okClosed(): GithubIssueFetchResult {
    return { kind: 'ok', state: { state: 'closed', pull_request: {} } }
}

function okOpen(): GithubIssueFetchResult {
    return { kind: 'ok', state: { state: 'open' } }
}

describe('rate-limit constants (reviewer-facing figures)', () => {
    it('uses minutes-scale cooldown and a small per-tick cap', () => {
        // 15 minutes — not seconds. At 2 probes / 5s tick with a 15m per-session
        // cooldown, steady-state GitHub traffic for N blocked sessions is
        // about 4N/hour (N=100 → 400/hour), well under the 5,000/hour budget.
        // Without the cooldown, 2/tick × 720 ticks/hour = 1,440/hour floor;
        // with ten unchecked sessions per tick it would be 7,200/hour.
        expect(BLOCKER_RESOLUTION_CHECK_INTERVAL_MS).toBe(15 * 60 * 1000)
        expect(BLOCKER_RESOLUTION_MAX_PER_TICK).toBe(2)
        expect(BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS).toBe(30 * 60 * 1000)
    })
})

describe('resolveGithubBlocker', () => {
    it('treats closed (merged or not) as resolved', () => {
        expect(resolveGithubBlocker({ state: 'closed' })).toBe('resolved')
        expect(resolveGithubBlocker({ state: 'closed', pull_request: {} })).toBe('resolved')
    })

    it('treats open as open and missing/odd as unknown', () => {
        expect(resolveGithubBlocker({ state: 'open' })).toBe('open')
        expect(resolveGithubBlocker(null)).toBe('unknown')
        expect(resolveGithubBlocker({ state: 'wat' })).toBe('unknown')
    })
})

describe('resolveSessionBlocker', () => {
    it('resolves archived peers and non-blocking footers', () => {
        expect(resolveSessionBlocker(session({
            metadata: { path: '/tmp', host: 'h', lifecycleState: 'archived' },
            lastNotify: { status: 'blocked', at: NOW, note: 'stale' }
        }))).toBe('resolved')

        expect(resolveSessionBlocker(session({
            lastNotify: { status: 'done', at: NOW, note: null }
        }))).toBe('resolved')
    })

    it('stays open while the peer still reports a blocking footer', () => {
        expect(resolveSessionBlocker(session({
            lastNotify: { status: 'needs_decision', at: NOW, note: 'pick one' }
        }))).toBe('open')
    })

    it('fails closed when the peer is missing or has no footer', () => {
        expect(resolveSessionBlocker(null)).toBe('unknown')
        expect(resolveSessionBlocker(session({ lastNotify: null }))).toBe('unknown')
    })

    it('treats an acked peer blocker as resolved', () => {
        const at = NOW - 1_000
        expect(resolveSessionBlocker(session({
            lastNotify: { status: 'blocked', at, note: 'old' },
            blockedAck: { at, reason: 'handled', keys: [`notify:${at}`] }
        }))).toBe('resolved')
    })
})

describe('buildAutoResolvedReason', () => {
    it('always starts with the stable machine-readable prefix', () => {
        const reason = buildAutoResolvedReason([
            { kind: 'github', owner: 'tiann', repo: 'hapi', number: 987, host: 'github.com' }
        ])
        expect(reason.startsWith(AUTO_RESOLVED_REASON_PREFIX)).toBe(true)
        expect(reason).toBe(
            'auto-resolved:tiann/hapi#987: status corrected, session not resumed'
        )
    })
})

describe('evaluateBlockedSession', () => {
    it('clears when the cited PR is closed', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: () => null
        }
        const clearance = await evaluateBlockedSession(session(), deps)
        expect(clearance).not.toBeNull()
        expect(clearance!.observedKey).toBe(`notify:${NOW - 30_000}`)
        expect(clearance!.reason.startsWith(AUTO_RESOLVED_REASON_PREFIX)).toBe(true)
        expect(clearance!.reason).toContain('tiann/hapi#987')
        expect(clearance!.reason).toContain('not resumed')
    })

    it('leaves the status alone when the PR is still open', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okOpen(),
            getSession: () => null
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
    })

    it('fails closed on GitHub fetch miss / unknown state', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: () => null
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
    })

    it('fails closed on rate_limited (no clear)', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'rate_limited' }),
            getSession: () => null
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
    })

    it('fails closed when prose has no safely-parsed reference', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: () => null
        }
        const stuck = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting for #192 to land'
            }
        })
        expect(await evaluateBlockedSession(stuck, deps)).toBeNull()
    })

    it('requires every parsed reference to resolve (partial clear fails closed)', async () => {
        const peerId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Waiting on tiann/hapi#987 and session ${peerId}`
            }
        })
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: (id) => id === peerId
                ? session({
                    id: peerId,
                    lastNotify: { status: 'blocked', at: NOW, note: 'still stuck' }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('clears when a peer dependency is done', async () => {
        const peerId = 'cccccccc-dddd-4eee-8fff-000011112222'
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Blocked on peer /sessions/${peerId}`
            }
        })
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: (id) => id === peerId
                ? session({
                    id: peerId,
                    lastNotify: { status: 'done', at: NOW, note: null }
                })
                : null
        }
        const clearance = await evaluateBlockedSession(blocked, deps)
        expect(clearance).not.toBeNull()
        expect(clearance!.reason).toContain(peerId)
        expect(clearance!.reason.startsWith(AUTO_RESOLVED_REASON_PREFIX)).toBe(true)
    })

    it('skips sessions whose footer is already acked', async () => {
        const at = NOW - 30_000
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: () => null
        }
        const acked = session({
            blockedAck: { at, reason: 'already handled', keys: [`notify:${at}`] }
        })
        expect(await evaluateBlockedSession(acked, deps)).toBeNull()
    })
})

describe('sessionStillHasBlocker (ordering guard)', () => {
    it('is true only while the exact blocking footer remains', () => {
        const at = NOW - 30_000
        const clearance = {
            observedKey: `notify:${at}`
        }
        expect(sessionStillHasBlocker(session(), clearance)).toBe(true)
        expect(sessionStillHasBlocker(session({
            lastNotify: { status: 'done', at, note: null }
        }), clearance)).toBe(false)
        expect(sessionStillHasBlocker(session({
            lastNotify: { status: 'blocked', at: at + 1, note: 'newer' }
        }), clearance)).toBe(false)
        expect(sessionStillHasBlocker(session({
            blockedAck: { at, reason: 'gone', keys: [`notify:${at}`] }
        }), clearance)).toBe(false)
        expect(sessionStillHasBlocker(null, clearance)).toBe(false)
    })
})

describe('runBlockerResolutionSweep', () => {
    it('applies clearances through the provided ack path and respects cooldown', async () => {
        const state = createBlockerResolutionSweepState()
        const applied: BlockerClearance[] = []
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: () => null
        }
        const sessions = [session()]

        const first = await runBlockerResolutionSweep({
            sessions,
            deps,
            state,
            now: NOW,
            intervalMs: 60_000,
            applyClearance: (clearance) => {
                applied.push(clearance)
                return true
            }
        })
        expect(first).toHaveLength(1)
        expect(applied).toHaveLength(1)
        expect(applied[0]!.observedKey).toMatch(/^notify:/)
        expect(applied[0]!.reason.startsWith(AUTO_RESOLVED_REASON_PREFIX)).toBe(true)

        const second = await runBlockerResolutionSweep({
            sessions,
            deps,
            state,
            now: NOW + 1_000,
            intervalMs: 60_000,
            applyClearance: () => {
                throw new Error('should not apply again inside cooldown')
            }
        })
        expect(second).toHaveLength(0)
        expect(applied).toHaveLength(1)
    })

    it('skips apply when the ordering guard sees the session moved on', async () => {
        const state = createBlockerResolutionSweepState()
        let applied = 0
        await runBlockerResolutionSweep({
            sessions: [session()],
            deps: {
                fetchGithubIssue: async () => okClosed(),
                getSession: () => null
            },
            state,
            now: NOW,
            getSessionForApply: () => session({
                lastNotify: { status: 'done', at: NOW - 30_000, note: null }
            }),
            applyClearance: () => {
                applied += 1
                return true
            }
        })
        expect(applied).toBe(0)
    })

    it('backs off globally after a rate_limited GitHub response', async () => {
        const state = createBlockerResolutionSweepState()
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return { kind: 'rate_limited' }
            },
            getSession: () => null
        }
        await runBlockerResolutionSweep({
            sessions: [
                session({ id: 'a' }),
                session({
                    id: 'b',
                    lastNotify: {
                        status: 'blocked',
                        at: NOW - 29_000,
                        note: 'Waiting on tiann/hapi#988'
                    }
                })
            ],
            deps,
            state,
            now: NOW,
            maxPerTick: 2,
            rateLimitBackoffMs: 30 * 60 * 1000,
            applyClearance: () => false
        })
        // First candidate hits rate_limited; second should short-circuit without
        // another network-shaped call once the sweep stamped the backoff…
        // Both may still enter evaluate, but fetchGithubIssue wrapper returns
        // rate_limited without calling deps after the stamp on the same `now`.
        expect(state.githubRateLimitedUntil).toBe(NOW + 30 * 60 * 1000)
        // First fetch from deps; subsequent github checks in the same tick use
        // the wrapper's early return (fetches stays 1) OR may call once each
        // before stamp — either way no clearance and backoff is set.
        expect(fetches).toBeGreaterThanOrEqual(1)
        expect(fetches).toBeLessThanOrEqual(2)

        fetches = 0
        await runBlockerResolutionSweep({
            sessions: [session({ id: 'c', lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on tiann/hapi#999'
            } })],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: () => null
            },
            state,
            now: NOW + 1_000,
            applyClearance: () => {
                throw new Error('must not clear while rate-limited')
            }
        })
        expect(fetches).toBe(0)
    })

    it('does nothing when disabled', async () => {
        const state = createBlockerResolutionSweepState()
        const result = await runBlockerResolutionSweep({
            sessions: [session()],
            deps: {
                fetchGithubIssue: async () => okClosed(),
                getSession: () => null
            },
            state,
            enabled: false,
            applyClearance: () => {
                throw new Error('disabled')
            }
        })
        expect(result).toHaveLength(0)
    })

    it('caps probes per tick', async () => {
        let fetches = 0
        const state = createBlockerResolutionSweepState()
        const sessions = [1, 2, 3, 4].map((n) => session({
            id: `sid-${n}`,
            lastNotify: {
                status: 'blocked',
                at: NOW - n,
                note: `Waiting on tiann/hapi#${900 + n}`
            }
        }))
        await runBlockerResolutionSweep({
            sessions,
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okOpen()
                },
                getSession: () => null
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => false
        })
        expect(fetches).toBe(2)
    })
})

describe('listBlockerResolutionCandidates', () => {
    it('includes blocking statuses and skips done / acked', () => {
        const at = NOW
        const candidates = listBlockerResolutionCandidates([
            session({ id: 'a', lastNotify: { status: 'blocked', at, note: 'x' } }),
            session({ id: 'b', lastNotify: { status: 'needs_decision', at, note: 'y' } }),
            session({ id: 'c', lastNotify: { status: 'done', at, note: null } }),
            session({
                id: 'd',
                lastNotify: { status: 'blocked', at, note: 'z' },
                blockedAck: { at, reason: 'gone', keys: [`notify:${at}`] }
            })
        ])
        expect(candidates.map((s) => s.id).sort()).toEqual(['a', 'b'])
    })
})

describe('isBlockerResolutionEnabled', () => {
    it('stays off with no token — avoids enabled-but-inert on the 60/hour ceiling', () => {
        expect(isBlockerResolutionEnabled({})).toBe(false)
        expect(isBlockerResolutionEnabled({ HAPI_BLOCKER_RESOLUTION: '1' })).toBe(false)
        expect(isBlockerResolutionEnabled({ GITHUB_TOKEN: '   ' })).toBe(false)
    })

    it('enables when a token resolves, and still honours explicit off', () => {
        expect(isBlockerResolutionEnabled({ GITHUB_TOKEN: 'ghs_test' })).toBe(true)
        expect(isBlockerResolutionEnabled({ GH_TOKEN: 'ghs_test' })).toBe(true)
        expect(isBlockerResolutionEnabled({
            GITHUB_TOKEN: 'ghs_test',
            HAPI_BLOCKER_RESOLUTION: '0'
        })).toBe(false)
        expect(isBlockerResolutionEnabled({
            GITHUB_TOKEN: 'ghs_test',
            HAPI_BLOCKER_RESOLUTION: 'off'
        })).toBe(false)
    })
})

describe('createGithubIssueFetcher', () => {
    it('GETs the issues API and returns null-shaped miss on non-OK', async () => {
        const calls: string[] = []
        const fetchImpl: typeof fetch = (async (input: string | URL | Request) => {
            calls.push(String(input))
            return new Response(JSON.stringify({ state: 'closed' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            })
        }) as typeof fetch
        const fetcher = createGithubIssueFetcher({ fetchImpl, token: 't' })
        const state = await fetcher({
            kind: 'github',
            owner: 'tiann',
            repo: 'hapi',
            number: 987,
            host: 'github.com'
        })
        expect(state).toEqual({ kind: 'ok', state: { state: 'closed' } })
        expect(calls[0]).toContain('/repos/tiann/hapi/issues/987')

        const fetch404 = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch
        const missing = createGithubIssueFetcher({ fetchImpl: fetch404 })
        expect(await missing({
            kind: 'github',
            owner: 'tiann',
            repo: 'hapi',
            number: 1,
            host: 'github.com'
        })).toEqual({ kind: 'miss' })
    })

    it('reports rate_limited on 403/429 and invokes onRateLimited', async () => {
        let notified = 0
        const fetch429 = (async () => new Response('slow down', { status: 429 })) as unknown as typeof fetch
        const fetcher = createGithubIssueFetcher({
            fetchImpl: fetch429,
            onRateLimited: () => {
                notified += 1
            }
        })
        expect(await fetcher({
            kind: 'github',
            owner: 'tiann',
            repo: 'hapi',
            number: 1,
            host: 'github.com'
        })).toEqual({ kind: 'rate_limited' })
        expect(notified).toBe(1)
    })
})

describe('checkBlockerReference', () => {
    it('routes github and session refs', async () => {
        expect(await checkBlockerReference(
            { kind: 'github', owner: 'a', repo: 'b', number: 1, host: 'github.com' },
            {
                fetchGithubIssue: async () => okOpen(),
                getSession: () => null
            }
        )).toBe('open')

        expect(await checkBlockerReference(
            { kind: 'session', sessionId: 'x' },
            {
                fetchGithubIssue: async () => ({ kind: 'miss' }),
                getSession: () => session({
                    lastNotify: { status: 'completed', at: NOW, note: null }
                })
            }
        )).toBe('resolved')
    })
})
