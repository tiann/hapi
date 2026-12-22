import { describe, expect, it } from 'bun:test'
import type { Session } from '@hapi/protocol/types'
import {
    parseBlockerReferences,
    selectAutoClearableBlockerReferences
} from './blockerReference'
import {
    AUTO_RESOLVED_REASON_PREFIX,
    BLOCKER_RESOLUTION_CHECK_INTERVAL_MS,
    BLOCKER_RESOLUTION_MAX_PER_TICK,
    BLOCKER_RESOLUTION_MAX_GITHUB_PER_HOUR,
    BLOCKER_RESOLUTION_GITHUB_HOUR_MS,
    BLOCKER_RESOLUTION_MAX_GITHUB_REFS,
    BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS,
    BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS,
    BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS,
    BLOCKER_RESOLUTION_REPO_COOLDOWN_MS,
    BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS,
    BLOCKER_RESOLUTION_GITHUB_TIMEOUT_MS,
    blockerResolutionCheckIntervalMs,
    buildAutoResolvedReason,
    checkBlockerReference,
    createBlockerResolutionSweepState,
    createGithubIssueFetcher,
    evaluateBlockedSession,
    githubItemKey,
    githubRateLimitRetryAfterMs,
    githubRepoKey,
    isAutoClearableBlockedStatus,
    isBlockerResolutionEnabled,
    listBlockerResolutionCandidates,
    resolveGithubBlocker,
    runBlockerResolutionSweep,
    sessionStillHasBlocker,
    tryConsumeGithubHourlyBudget,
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

/** Closed+merged PR — clears PR-shaped waits (#2994 terminal field). */
function okClosed(): GithubIssueFetchResult {
    return {
        kind: 'ok',
        state: {
            state: 'closed',
            pull_request: { merged_at: '2026-01-01T00:00:00Z' }
        }
    }
}

function okOpen(): GithubIssueFetchResult {
    return { kind: 'ok', state: { state: 'open' } }
}

/** Test stub: ignore namespace unless a test asserts on it. */
function noSession(): BlockerResolutionDeps['getSession'] {
    return () => null
}

describe('rate-limit constants (reviewer-facing figures)', () => {
    it('uses 60m GitHub cadence and 15m peer-only under the anonymous ceiling', () => {
        // Variant A is anonymous-only (60/h per IP). At 60m per session,
        // spend is ~1N/hour — about 60 sessions under a clean budget.
        expect(BLOCKER_RESOLUTION_CHECK_INTERVAL_MS).toBe(60 * 60 * 1000)
        expect(BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS).toBe(15 * 60 * 1000)
        expect(BLOCKER_RESOLUTION_MAX_PER_TICK).toBe(2)
        // Leave headroom under anonymous ~60/h so a first-pass backlog cannot
        // exhaust the shared IP budget in a few minutes via per-tick alone.
        expect(BLOCKER_RESOLUTION_MAX_GITHUB_PER_HOUR).toBe(50)
        expect(BLOCKER_RESOLUTION_GITHUB_HOUR_MS).toBe(60 * 60 * 1000)
        // Complete-match scope: a single explicit dependency only.
        expect(BLOCKER_RESOLUTION_MAX_GITHUB_REFS).toBe(1)
        expect(BLOCKER_RESOLUTION_RATE_LIMIT_BACKOFF_MS).toBe(30 * 60 * 1000)
        expect(BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS).toBe(15 * 60 * 1000)
        expect(BLOCKER_RESOLUTION_REPO_COOLDOWN_MS).toBe(BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS)
    })
})


describe('resolveGithubBlocker', () => {
    it('uses each entity type\'s most specific terminal field (#2994)', () => {
        // One rule: PR-shaped → merged_at; ordinary issue → state_reason=completed.
        expect(resolveGithubBlocker({
            state: 'closed',
            pull_request: { merged_at: '2026-01-01T00:00:00Z' }
        })).toBe('resolved')
        expect(resolveGithubBlocker({ state: 'closed', pull_request: {} })).toBe('open')
        expect(resolveGithubBlocker({
            state: 'closed',
            pull_request: { merged_at: null }
        })).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', state_reason: 'completed' }
        )).toBe('resolved')
        // Administrative stale-close is not done (#2994 / census evidence).
        expect(resolveGithubBlocker({ state: 'closed' })).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', state_reason: 'not_planned' }
        )).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', state_reason: 'duplicate' }
        )).toBe('open')
        // Enumerated but not a dedicated branch — fail closed via completed-only.
        expect(resolveGithubBlocker(
            { state: 'closed', state_reason: 'reopened' }
        )).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'open', state_reason: 'reopened' }
        )).toBe('open')
        // Linked-PR bare #N waits require pull_request metadata (#2967).
        expect(resolveGithubBlocker(
            { state: 'closed', state_reason: 'completed' },
            { requiresPullRequest: true }
        )).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: {} },
            { requiresPullRequest: true }
        )).toBe('open')
        expect(resolveGithubBlocker(
            {
                state: 'closed',
                pull_request: { merged_at: '2026-01-01T00:00:00Z' }
            },
            { requiresPullRequest: true }
        )).toBe('resolved')
    })

    it('bare PR cites require merged_at; unclassified predicates stay unresolved (#2966/#2994)', () => {
        // Bare majority — still clearable, but PR-shaped needs the merge field
        // (same rule as requiresMerge / issue completed — not a prose invert).
        const bare = selectAutoClearableBlockerReferences('Waiting on acme/app#42')
        expect(bare[0]).toMatchObject({ kind: 'github', requiresMerge: undefined })
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: null } },
            { requiresMerge: false }
        )).toBe('open')
        expect(resolveGithubBlocker(
            {
                state: 'closed',
                pull_request: { merged_at: '2026-01-01T00:00:00Z' }
            },
            { requiresMerge: false }
        )).toBe('resolved')
        // Residue after scaffold strip → unverifiable (not a false clear).
        expect(parseBlockerReferences('Waiting until acme/app#42 ships')).toEqual([
            expect.objectContaining({
                kind: 'unresolved',
                reason: 'unverifiable_condition',
                number: 42
            })
        ])
        expect(selectAutoClearableBlockerReferences('Waiting until acme/app#42 ships')).toEqual([])
    })

    it('requires merged_at when the footer stated a merge condition', () => {
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: {} },
            { requiresMerge: true }
        )).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: null } },
            { requiresMerge: true }
        )).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: '2026-01-01T00:00:00Z' } },
            { requiresMerge: true }
        )).toBe('resolved')
    })

    it('keeps prefix Depends on … merge blocked when PR is closed unmerged (#2967)', () => {
        const refs = selectAutoClearableBlockerReferences(
            'Depends on upstream PR merge acme/app#42'
        )
        expect(refs[0]).toMatchObject({ kind: 'github', requiresMerge: true })
        const ref = refs[0] as { requiresMerge?: boolean; requiresPullRequest?: boolean }
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: null } },
            {
                requiresMerge: ref.requiresMerge === true,
                requiresPullRequest: ref.requiresPullRequest === true
            }
        )).toBe('open')
    })

    it('clears Blocked on landing only when merged_at is present (#2967)', () => {
        const refs = selectAutoClearableBlockerReferences('Blocked on landing acme/app#42')
        expect(refs[0]).toMatchObject({ kind: 'github', requiresMerge: true })
        const ref = refs[0] as { requiresMerge?: boolean; requiresPullRequest?: boolean }
        const opts = {
            requiresMerge: ref.requiresMerge === true,
            requiresPullRequest: ref.requiresPullRequest === true
        }
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: null } },
            opts
        )).toBe('open')
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: '2026-01-01T00:00:00Z' } },
            opts
        )).toBe('resolved')
    })

    it('keeps Blocked until … landed open when closed unmerged (#2967)', () => {
        const refs = selectAutoClearableBlockerReferences('Blocked until acme/app#42 landed')
        expect(refs[0]).toMatchObject({ kind: 'github', requiresMerge: true })
        const ref = refs[0] as { requiresMerge?: boolean; requiresPullRequest?: boolean }
        expect(resolveGithubBlocker(
            { state: 'closed', pull_request: { merged_at: null } },
            {
                requiresMerge: ref.requiresMerge === true,
                requiresPullRequest: ref.requiresPullRequest === true
            }
        )).toBe('open')
    })

    it('treats open as open and missing/odd as unknown', () => {
        expect(resolveGithubBlocker({ state: 'open' })).toBe('open')
        expect(resolveGithubBlocker(null)).toBe('unknown')
        expect(resolveGithubBlocker({ state: 'wat' })).toBe('unknown')
    })
})


describe('buildAutoResolvedReason', () => {
    it('always starts with the stable machine-readable prefix', () => {
        const reason = buildAutoResolvedReason([
            { kind: 'github', owner: 'tiann', repo: 'hapi', number: 987, host: 'github.com' }
        ])
        expect(reason.startsWith(AUTO_RESOLVED_REASON_PREFIX)).toBe(true)
        expect(reason).toBe(
            'auto-resolved:tiann/hapi#987: appears resolved'
        )
    })
})

describe('evaluateBlockedSession', () => {
    it('clears when the cited PR is closed', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
        }
        const clearance = await evaluateBlockedSession(session(), deps)
        expect(clearance).not.toBeNull()
        expect(clearance!.observedKey).toBe(`notify:${NOW - 30_000}`)
        expect(clearance!.reason.startsWith(AUTO_RESOLVED_REASON_PREFIX)).toBe(true)
        expect(clearance!.reason).toContain('tiann/hapi#987')
        expect(clearance!.reason).toContain('appears resolved')
        expect(clearance!.reopenable).toBe(false)
    })

    it('marks a completed ordinary issue hint as reopenable', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: { state: 'closed', state_reason: 'completed' }
            }),
            getSession: noSession()
        }
        const clearance = await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on issue tiann/hapi#987'
            }
        }), deps)
        expect(clearance).not.toBeNull()
        expect(clearance!.reopenable).toBe(true)
    })

    it('leaves the status alone when the PR is still open', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okOpen(),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
    })

    it('fails closed on GitHub fetch miss / unknown state', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
    })

    it('fails closed on rate_limited (no clear)', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'rate_limited' }),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
    })

    it('fails closed when prose has no safely-parsed reference', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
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
            getSession: (id, namespace) => id === peerId && namespace === 'default'
                ? session({
                    id: peerId,
                    namespace: 'default',
                    lastNotify: { status: 'blocked', at: NOW, note: 'still stuck' }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('does not auto-clear a peer dependency when done (#2992)', async () => {
        // Peer path deferred: timestamps cannot prove the completion belongs
        // to the work the waiter cited. Manual acknowledgement only.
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
            getSession: (id, namespace) => id === peerId && namespace === 'default'
                ? session({
                    id: peerId,
                    namespace: 'default',
                    lastNotify: { status: 'done', at: NOW, note: null }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('does not clear owner/repo#PR N waits on a closed ordinary issue', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: { state: 'closed' }
            }),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#PR 42'
            }
        }), deps)).toBeNull()
    })

    it('does not resolve a peer from another namespace (confused deputy)', async () => {
        // Peer auto-clear deferred (#2992): no lookup is offered at all.
        // When #2992 restores the path, namespace scoping must still hold —
        // keep the foreign-peer fixture so the regression shape is obvious.
        const peerId = 'dddddddd-eeee-4fff-8000-111122223333'
        const blocked = session({
            namespace: 'ns-a',
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Blocked on peer /sessions/${peerId}`
            }
        })
        const foreignPeer = session({
            id: peerId,
            namespace: 'ns-b',
            lastNotify: { status: 'done', at: NOW, note: null }
        })
        const lookups: Array<{ id: string; namespace: string }> = []
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: (id, namespace) => {
                lookups.push({ id, namespace })
                // Mimic getSessionByNamespace: foreign namespace → undefined.
                if (id === peerId && namespace === foreignPeer.namespace) return foreignPeer
                return null
            }
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
        expect(lookups).toEqual([])
    })

    it('skips sessions whose footer is already acked', async () => {
        const at = NOW - 30_000
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
        }
        const acked = session({
            blockedAck: { at, reason: 'already handled', keys: [`notify:${at}`] }
        })
        expect(await evaluateBlockedSession(acked, deps)).toBeNull()
    })

    it('does not auto-clear needs_decision when a contextual link closes', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
        }
        const stuck = session({
            lastNotify: {
                status: 'needs_decision',
                at: NOW - 30_000,
                note: 'Need operator approval before rollout. Context in acme/app#42.'
            }
        })
        expect(isAutoClearableBlockedStatus('needs_decision')).toBe(false)
        expect(isAutoClearableBlockedStatus('needs_input')).toBe(false)
        expect(isAutoClearableBlockedStatus('blocked_on_operator')).toBe(false)
        expect(isAutoClearableBlockedStatus('failed')).toBe(false)
        expect(isAutoClearableBlockedStatus('error')).toBe(false)
        expect(isAutoClearableBlockedStatus('blocked')).toBe(true)
        expect(await evaluateBlockedSession(stuck, deps)).toBeNull()
    })

    it('does not clear a blocked footer when the cite is only context for an operator action', async () => {
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession()
        }
        const stuck = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Need operator approval before rollout. Context in acme/app#42.'
            }
        })
        expect(await evaluateBlockedSession(stuck, deps)).toBeNull()
        expect(fetches).toBe(0)
    })

    it('skips clipped notify notes so a truncated #192… cannot clear on #192', async () => {
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession()
        }
        const clipped = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `${'Waiting on context '.repeat(8)}acme/app#192…`
            }
        })
        expect(await evaluateBlockedSession(clipped, deps)).toBeNull()
        expect(fetches).toBe(0)
    })

    it('keeps a merge-conditioned footer blocked when the PR closed unmerged', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: { state: 'closed', pull_request: { merged_at: null } }
            }),
            getSession: noSession()
        }
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Blocked until https://github.com/acme/app/pull/42 merges'
            }
        })
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('keeps a to-land wait blocked when the PR closed unmerged', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: { state: 'closed', pull_request: { merged_at: null } }
            }),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting for PR acme/app#42 to land'
            }
        }), deps)).toBeNull()
    })

    it('keeps an explicit PR wait blocked when a closed issue lacks pull_request', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: { state: 'closed' }
            }),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on PR acme/app#42'
            }
        }), deps)).toBeNull()
    })

    it('does not clear issue #N waits via a linked PR of the same number', async () => {
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on issue #42'
            },
            metadata: {
                path: '/tmp/p',
                host: 'h',
                lifecycleState: 'idle',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'acme/app',
                    number: 42,
                    url: 'https://github.com/acme/app/pull/42',
                    role: 'primary'
                }]
            }
        }), deps)).toBeNull()
        expect(fetches).toBe(0)
    })

    it('keeps "must be merged" footers blocked when the PR closes unmerged', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: { state: 'closed', pull_request: { merged_at: null } }
            }),
            getSession: noSession()
        }
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'acme/app#42 must be merged before rollout'
            }
        })
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('clears a merge-conditioned footer when merged_at is present', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: {
                    state: 'closed',
                    pull_request: { merged_at: '2026-01-02T00:00:00Z' }
                }
            }),
            getSession: noSession()
        }
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Blocked until https://github.com/acme/app/pull/42 merges'
            }
        })
        expect(await evaluateBlockedSession(blocked, deps)).not.toBeNull()
    })

    it('does not clear when a peer dependency is still running', async () => {
        const peerId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Blocked on peer /sessions/${peerId} finishing the rebase`
            }
        })
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: (id, namespace) => id === peerId && namespace === 'default'
                ? session({
                    id: peerId,
                    namespace: 'default',
                    lastNotify: { status: 'running', at: NOW, note: null }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('does not clear when a contextual peer path is done but approval remains', async () => {
        const peerId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
        let lookups = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: (id) => {
                lookups += 1
                return id === peerId
                    ? session({
                        id: peerId,
                        lastNotify: { status: 'done', at: NOW, note: null }
                    })
                    : null
            }
        }
        const stuck = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Need operator approval before rollout. Context in /sessions/${peerId}.`
            }
        })
        expect(await evaluateBlockedSession(stuck, deps)).toBeNull()
        expect(lookups).toBe(0)
    })

    it('does not clear when a wait clause has an unqualified bare number', async () => {
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession()
        }
        const stuck = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#42 and #43'
            }
        })
        expect(await evaluateBlockedSession(stuck, deps)).toBeNull()
        // #42 may be fetched, but #43 unresolved keeps the badge.
        expect(fetches).toBeLessThanOrEqual(1)
    })

    it('does not clear when an unfinished peer is archived mid-work', async () => {
        const peerId = 'cccccccc-dddd-4eee-8fff-000011112222'
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Blocked on peer /sessions/${peerId} finishing the rebase`
            }
        })
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: (id, namespace) => id === peerId && namespace === 'default'
                ? session({
                    id: peerId,
                    namespace: 'default',
                    metadata: { path: '/tmp', host: 'h', lifecycleState: 'archived' },
                    lastNotify: { status: 'blocked', at: NOW, note: 'mid-rebase' }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('does not clear on a peer done footer that predates this wait', async () => {
        const peerId = 'eeeeeeee-ffff-4000-8000-111122223333'
        const waitAt = NOW - 10_000
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: waitAt,
                note: `Blocked on peer /sessions/${peerId} finishing the rebase`
            }
        })
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({ kind: 'miss' }),
            getSession: (id, namespace) => id === peerId && namespace === 'default'
                ? session({
                    id: peerId,
                    namespace: 'default',
                    lastNotify: { status: 'done', at: waitAt - 60_000, note: null }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
    })

    it('does not clear when operator sign-off remains beside a closed PR', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#42 and operator sign-off'
            }
        }), deps)).toBeNull()
    })

    it('does not clear when action and summary together retain an unverifiable wait', async () => {
        // pickNotifyNote joins both fields; the sweep must see the summary
        // condition even when action alone looks like a single-cite wait.
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#42\nRollout also requires production approval'
            }
        }), deps)).toBeNull()
    })

    it('keeps the badge when the matching source footer cannot be recovered', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession(),
            getFooterProbeText: () => null
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#42'
            }
        }), deps)).toBeNull()
    })

    it('upgrade: recovers original summary so an action-only stored note cannot hide approval', async () => {
        // Base formatter persisted action alone; original footer also required
        // production approval. Probe must use recovered fields, not the note.
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession(),
            getFooterProbeText: () =>
                'Waiting on acme/app#42\nRollout also requires production approval'
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                // Ambiguous upgrade note — looks like a single-cite wait.
                note: 'Waiting on acme/app#42'
            }
        }), deps)).toBeNull()
    })

    it('keeps the badge when a sibling wait outside approval patterns remains', async () => {
        // Approach: unrecognised residual conditions are unverifiable — not a
        // phrase-whitelist gap. Closing #42 must not hide pending smoke tests.
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession(),
            getFooterProbeText: () =>
                'Waiting on acme/app#42\nStaging smoke tests must also pass before rollout'
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#42'
            }
        }), deps)).toBeNull()
    })

    it('clears only a complete single-dependency wait', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession(),
            getFooterProbeText: () => 'Waiting on acme/app#42'
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/app#42'
            }
        }), deps)).not.toBeNull()
    })

    it('does not clear multi-dependency footers under complete-match scope', async () => {
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting on acme/one#1 and acme/two#2'
            }
        }), deps)).toBeNull()
        expect(fetches).toBe(0)
    })

    it('does not auto-clear a failed footer when a cited dependency resolves', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => ({
                kind: 'ok',
                state: {
                    state: 'closed',
                    pull_request: { merged_at: '2026-01-01T00:00:00Z' }
                }
            }),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'failed',
                at: NOW - 30_000,
                note: 'Retry once acme/app#42 merges'
            }
        }), deps)).toBeNull()
    })

    it('keeps a comma-separated merge list blocked when an earlier PR closes unmerged', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async (ref) => {
                if (ref.number === 44) {
                    return {
                        kind: 'ok',
                        state: {
                            state: 'closed',
                            pull_request: { merged_at: '2026-01-01T00:00:00Z' }
                        }
                    }
                }
                return {
                    kind: 'ok',
                    state: { state: 'closed', pull_request: { merged_at: null } }
                }
            },
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting for acme/app#42, acme/app#43, and acme/app#44 to merge'
            }
        }), deps)).toBeNull()
    })

    it('does not clear operator-approval waits when the cited PR closes', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting for operator approval on acme/app#42'
            }
        }), deps)).toBeNull()
    })

    it('keeps the badge when a shared merge list has an unmerged earlier PR', async () => {
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async (ref) => {
                if (ref.number === 42) {
                    return {
                        kind: 'ok',
                        state: { state: 'closed', pull_request: { merged_at: null } }
                    }
                }
                return {
                    kind: 'ok',
                    state: {
                        state: 'closed',
                        pull_request: { merged_at: '2026-01-01T00:00:00Z' }
                    }
                }
            },
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: 'Waiting for acme/app#42 and acme/app#43 to merge'
            }
        }), deps)).toBeNull()
    })

    it('discards clearance when linked PR metadata changes under a bare #N', () => {
        const at = NOW - 30_000
        const note = 'Waiting on #42'
        const clearance = {
            observedKey: `notify:${at}`,
            observedStatus: 'blocked',
            observedNote: note,
            observedNotifyUpdatedAt: null as number | null,
            refs: [{
                kind: 'github' as const,
                owner: 'acme',
                repo: 'old',
                number: 42,
                host: 'github.com' as const
            }]
        }
        const live = session({
            lastNotify: { status: 'blocked', at, note },
            metadata: {
                path: '/tmp',
                host: 'h',
                lifecycleState: 'idle',
                externalRefs: [{
                    kind: 'github_pr',
                    repo: 'acme/new',
                    number: 42,
                    url: 'https://github.com/acme/new/pull/42',
                    role: 'primary'
                }]
            }
        })
        expect(sessionStillHasBlocker(live, clearance)).toBe(false)
    })
})

describe('sessionStillHasBlocker (ordering guard)', () => {
    it('is true only while the exact blocking footer remains', () => {
        const at = NOW - 30_000
        const clearance = {
            observedKey: `notify:${at}`,
            observedStatus: 'blocked',
            observedNote: 'Waiting on upstream PR tiann/hapi#987',
            observedNotifyUpdatedAt: null as number | null,
            refs: [{
                kind: 'github' as const,
                owner: 'tiann',
                repo: 'hapi',
                number: 987,
                host: 'github.com' as const
            }]
        }
        expect(sessionStillHasBlocker(session(), clearance)).toBe(true)
        expect(sessionStillHasBlocker(session({
            lastNotify: { status: 'done', at, note: null }
        }), clearance)).toBe(false)
        expect(sessionStillHasBlocker(session({
            lastNotify: { status: 'blocked', at: at + 1, note: 'newer' }
        }), clearance)).toBe(false)
        expect(sessionStillHasBlocker(session({
            // Same author `at`, replaced status — must not inherit clearance.
            lastNotify: { status: 'needs_decision', at, note: clearance.observedNote }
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
            getSession: noSession()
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
                getSession: noSession()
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
        const warnings: unknown[][] = []
        const originalWarn = console.warn
        console.warn = (...args: unknown[]) => {
            warnings.push(args)
        }
        const deps: BlockerResolutionDeps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return { kind: 'rate_limited' }
            },
            getSession: noSession()
        }
        try {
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
            expect(warnings.some((args) =>
                typeof args[0] === 'string'
                && args[0].includes('entering global GitHub backoff')
            )).toBe(true)

            fetches = 0
            warnings.length = 0
            const duringBackoff = session({ id: 'c', lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on tiann/hapi#999'
            } })
            await runBlockerResolutionSweep({
                sessions: [duringBackoff],
                deps: {
                    fetchGithubIssue: async () => {
                        fetches += 1
                        return okClosed()
                    },
                    getSession: noSession()
                },
                state,
                now: NOW + 1_000,
                applyClearance: () => {
                    throw new Error('must not clear while rate-limited')
                }
            })
            expect(fetches).toBe(0)
            // Backoff skips are deferred — do not stamp the hourly cooldown.
            expect(state.lastCheckedAt.has('c')).toBe(false)
            // Quiet-from-backoff must be distinguishable from quiet-from-nothing.
            expect(warnings.some((args) =>
                typeof args[0] === 'string'
                && args[0].includes('in global backoff')
            )).toBe(true)
            expect(state.loggedRateLimitedUntil).toBe(state.githubRateLimitedUntil)

            // Same window again — no second deferred log (once per until value).
            warnings.length = 0
            await runBlockerResolutionSweep({
                sessions: [session({ id: 'd', lastNotify: {
                    status: 'blocked',
                    at: NOW - 2,
                    note: 'Waiting on tiann/hapi#1000'
                } })],
                deps: {
                    fetchGithubIssue: async () => {
                        fetches += 1
                        return okClosed()
                    },
                    getSession: noSession()
                },
                state,
                now: NOW + 2_000,
                applyClearance: () => false
            })
            expect(warnings.some((args) =>
                typeof args[0] === 'string'
                && args[0].includes('in global backoff')
            )).toBe(false)
            expect(state.lastCheckedAt.has('d')).toBe(false)

            // First tick after backoff expires — previously unchecked candidate runs.
            fetches = 0
            const afterBackoff = await runBlockerResolutionSweep({
                sessions: [duringBackoff],
                deps: {
                    fetchGithubIssue: async () => {
                        fetches += 1
                        return okClosed()
                    },
                    getSession: noSession()
                },
                state,
                now: state.githubRateLimitedUntil + 1,
                applyClearance: () => true
            })
            expect(fetches).toBe(1)
            expect(afterBackoff).toHaveLength(1)
        } finally {
            console.warn = originalWarn
        }
    })

    it('does nothing when disabled', async () => {
        const state = createBlockerResolutionSweepState()
        const result = await runBlockerResolutionSweep({
            sessions: [session()],
            deps: {
                fetchGithubIssue: async () => okClosed(),
                getSession: noSession()
            },
            state,
            enabled: false,
            applyClearance: () => {
                throw new Error('disabled')
            }
        })
        expect(result).toHaveLength(0)
    })

    it('defers transcript recovery until item cooldown expires', async () => {
        const state = createBlockerResolutionSweepState()
        const waiter = session({
            id: 'cooldown-waiter',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/app#42'
            }
        })
        const retryAfter = NOW + BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS
        let probeCalls = 0
        const deps = {
            fetchGithubIssue: async () =>
                ({ kind: 'deferred' as const, retryAfter }),
            getSession: noSession(),
            getFooterProbeText: () => {
                probeCalls += 1
                return 'Waiting on acme/app#42'
            }
        }
        const first = await runBlockerResolutionSweep({
            sessions: [waiter],
            deps,
            state,
            now: NOW,
            applyClearance: () => true
        })
        expect(first).toHaveLength(0)
        expect(probeCalls).toBe(1)
        expect(state.githubRetryAfter.get(`cooldown-waiter:notify:${NOW - 1}`)).toEqual({
            until: retryAfter,
            notifyUpdatedAt: null
        })

        // Mid-cooldown tick must not re-evaluate (no second transcript decode).
        const mid = await runBlockerResolutionSweep({
            sessions: [waiter],
            deps,
            state,
            now: NOW + 5_000,
            applyClearance: () => true
        })
        expect(mid).toHaveLength(0)
        expect(probeCalls).toBe(1)
    })

    it('reuses cached probe text across budget-deferred ticks', async () => {
        const state = createBlockerResolutionSweepState()
        const first = session({
            id: 'budget-a',
            lastNotify: {
                status: 'blocked',
                at: NOW - 2,
                note: 'Waiting on acme/one#1'
            }
        })
        const second = session({
            id: 'budget-b',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/two#2'
            }
        })
        let probeB = 0
        let fetches = 0
        const deps = {
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession(),
            getFooterProbeText: (session: { id: string }) => {
                if (session.id === 'budget-b') probeB += 1
                return session.id === 'budget-a'
                    ? 'Waiting on acme/one#1'
                    : 'Waiting on acme/two#2'
            }
        }
        // maxPerTick=1: first waiter spends the budget; second defers after probe.
        await runBlockerResolutionSweep({
            sessions: [first, second],
            deps,
            state,
            now: NOW,
            maxPerTick: 1,
            intervalMs: 0,
            applyClearance: () => true
        })
        expect(fetches).toBe(1)
        expect(probeB).toBe(1)

        // Next tick: budget resets, second waiter must not re-decode transcript.
        await runBlockerResolutionSweep({
            sessions: [first, second],
            deps,
            state,
            now: NOW + 5_000,
            maxPerTick: 1,
            intervalMs: 0,
            applyClearance: () => true
        })
        expect(probeB).toBe(1)
    })

    it('retries a null probe-cache miss after the footer reappears in transcript', async () => {
        // Bot Minor: caching a recovery miss forever leaves the badge stuck
        // when an exact replay later puts the footer back in the window.
        const state = createBlockerResolutionSweepState()
        const waiter = session({
            id: 'probe-miss-retry',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/app#42'
            }
        })
        let probeCalls = 0
        let probeText: string | null = null
        const deps = {
            fetchGithubIssue: async () => okClosed(),
            getSession: noSession(),
            getFooterProbeText: () => {
                probeCalls += 1
                return probeText
            }
        }
        const first = await runBlockerResolutionSweep({
            sessions: [waiter],
            deps,
            state,
            now: NOW,
            intervalMs: 0,
            applyClearance: () => true
        })
        expect(first).toHaveLength(0)
        expect(probeCalls).toBe(1)

        probeText = 'Waiting on acme/app#42'
        const second = await runBlockerResolutionSweep({
            sessions: [waiter],
            deps,
            state,
            now: NOW + 5_000,
            intervalMs: 0,
            applyClearance: () => true
        })
        expect(probeCalls).toBe(2)
        expect(second).toHaveLength(1)
    })

    it('discards GitHub retry deadline when notify revision advances at same at', async () => {
        // Same author `at`, new hub revision — stale retry key must not
        // suppress the GitHub evaluate path.
        const state = createBlockerResolutionSweepState()
        const at = NOW - 1
        state.githubRetryAfter.set(`rev-waiter:notify:${at}`, {
            until: NOW + 60_000,
            notifyUpdatedAt: 1
        })
        const ghWait = session({
            id: 'rev-waiter',
            lastNotify: {
                status: 'blocked',
                at,
                note: 'Waiting on acme/app#42'
            },
            // Same author at, replacement footer — new hub revision.
            notifyUpdatedAt: 2
        })
        let fetches = 0
        const cleared = await runBlockerResolutionSweep({
            sessions: [ghWait],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            applyClearance: () => true
        })
        expect(fetches).toBeGreaterThan(0)
        expect(cleared).toHaveLength(1)
        expect(cleared[0]!.sessionId).toBe('rev-waiter')
    })

    it('does not spend GETs on multi-dependency footers (complete-match scope)', async () => {
        let fetches = 0
        const state = createBlockerResolutionSweepState()
        const multi = session({
            id: 'multi',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1 and acme/two#2'
            }
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [multi],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(fetches).toBe(0)
        expect(cleared).toHaveLength(0)
        expect(state.lastCheckedAt.has('multi')).toBe(true)
        expect(state.githubVerdictBySession.has('multi')).toBe(false)
    })

    it('skips multi-cite footers without spending under the single-dep clear limit', async () => {
        let fetches = 0
        const state = createBlockerResolutionSweepState()
        const multi = session({
            id: 'too-many',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1 and acme/two#2 and acme/three#3'
            }
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [multi],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(fetches).toBe(0)
        expect(cleared).toHaveLength(0)
        expect(state.lastCheckedAt.has('too-many')).toBe(true)
        expect(state.githubVerdictBySession.has('too-many')).toBe(false)
    })

    it('revalidates an expired cached closure before clearing (reopen case)', async () => {
        const state = createBlockerResolutionSweepState()
        const blocked = session({
            id: 'reopen',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1'
            }
        })
        // Seed a stale closed observation past TTL.
        state.githubVerdictBySession.set('reopen', {
            observedKey: `notify:${NOW - 1}`,
            note: blocked.lastNotify!.note,
            updatedAt: NOW - BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS - 1,
            byItem: new Map([
                ['acme/one#1', {
                    verdict: 'resolved',
                    observedAt: NOW - BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS - 1
                }]
            ])
        })
        const calls: string[] = []
        const cleared = await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: async (ref) => {
                    calls.push(`${ref.owner}/${ref.repo}#${ref.number}`)
                    return okOpen() // reopened since the stale cache entry
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(calls).toEqual(['acme/one#1'])
        expect(cleared).toHaveLength(0)
    })

    it('clears a merge-conditioned single dependency when merged_at is durable', async () => {
        const calls: string[] = []
        const state = createBlockerResolutionSweepState()
        const mergedBody = JSON.stringify({
            state: 'closed',
            pull_request: { merged_at: '2026-01-01T00:00:00Z' }
        })
        const fetcher = createGithubIssueFetcher({
            itemLastNetworkAt: state.itemLastNetworkAt,
            itemCooldownMs: BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS,
            now: () => NOW,
            fetchImpl: (async (input: string | URL | Request) => {
                const url = String(input)
                calls.push(url)
                return new Response(mergedBody, {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' }
                })
            }) as typeof fetch
        })
        const blocked = session({
            id: 'one-ref',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting for acme/one#1 to merge'
            }
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: { fetchGithubIssue: fetcher, getSession: noSession() },
            state,
            now: NOW,
            maxPerTick: 1,
            applyClearance: () => true
        })
        expect(cleared).toHaveLength(1)
        expect(calls).toHaveLength(1)
        expect(state.githubVerdictBySession.has('one-ref')).toBe(false)
    })

    it('revalidates reopenable cached closures before clearing (within TTL)', async () => {
        const state = createBlockerResolutionSweepState()
        const blocked = session({
            id: 'reopenable',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1'
            }
        })
        // Fresh non-durable closure — must be revalidated before ack.
        state.githubVerdictBySession.set('reopenable', {
            observedKey: `notify:${NOW - 1}`,
            note: blocked.lastNotify!.note,
            updatedAt: NOW - 1_000,
            byItem: new Map([
                ['acme/one#1', {
                    verdict: 'resolved',
                    observedAt: NOW - 1_000,
                    durable: false
                }]
            ])
        })
        const calls: string[] = []
        const cleared = await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: async (ref) => {
                    calls.push(`${ref.owner}/${ref.repo}#${ref.number}`)
                    return okOpen() // reopened
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(calls).toEqual(['acme/one#1'])
        expect(cleared).toHaveLength(0)
    })

    it('clears multiple waiters on the same PR with one shared GET this sweep', async () => {
        let fetches = 0
        const state = createBlockerResolutionSweepState()
        const note = 'Waiting on acme/shared#7'
        const a = session({
            id: 'waiter-a',
            lastNotify: { status: 'blocked', at: NOW - 1, note }
        })
        const b = session({
            id: 'waiter-b',
            lastNotify: { status: 'blocked', at: NOW - 1, note }
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [a, b],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            intervalMs: 0,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(fetches).toBe(1)
        expect(cleared.map((c) => c.sessionId).sort()).toEqual(['waiter-a', 'waiter-b'])
    })

    it('schedules least-recently-checked sessions first under quota', async () => {
        const state = createBlockerResolutionSweepState()
        // Session A was checked recently; B never — B must win the budget.
        state.lastCheckedAt.set('sess-a', NOW - 1_000)
        const sessA = session({
            id: 'sess-a',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/early#1'
            }
        })
        const sessB = session({
            id: 'sess-b',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/later#2'
            }
        })
        const order: string[] = []
        await runBlockerResolutionSweep({
            sessions: [sessA, sessB],
            deps: {
                fetchGithubIssue: async (ref) => {
                    order.push(`${ref.repo}#${ref.number}`)
                    return okOpen()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            intervalMs: 0,
            maxPerTick: 1,
            applyClearance: () => true
        })
        expect(order[0]).toBe('later#2')
    })

    it('does not clear two closed items cited together (complete-match single-dep)', async () => {
        const calls: string[] = []
        const state = createBlockerResolutionSweepState()
        const fetcher = createGithubIssueFetcher({
            itemLastNetworkAt: state.itemLastNetworkAt,
            now: () => NOW,
            fetchImpl: (async (input: string | URL | Request) => {
                const url = String(input)
                calls.push(url)
                return new Response(JSON.stringify({
                    state: 'closed',
                    pull_request: { merged_at: '2026-01-01T00:00:00Z' }
                }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' }
                })
            }) as typeof fetch
        })
        const blocked = session({
            id: 'same-repo',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/app#10 and acme/app#11'
            }
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: fetcher,
                getSession: noSession()
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(calls).toHaveLength(0)
        expect(cleared).toHaveLength(0)
    })
})

describe('listBlockerResolutionCandidates', () => {
    it('includes dependency-shaped statuses and skips operator-action / done / acked', () => {
        const at = NOW
        const candidates = listBlockerResolutionCandidates([
            session({ id: 'a', lastNotify: { status: 'blocked', at, note: 'x' } }),
            session({ id: 'b', lastNotify: { status: 'needs_decision', at, note: 'y' } }),
            session({ id: 'c', lastNotify: { status: 'done', at, note: null } }),
            session({
                id: 'd',
                lastNotify: { status: 'blocked', at, note: 'z' },
                blockedAck: { at, reason: 'gone', keys: [`notify:${at}`] }
            }),
            session({ id: 'e', lastNotify: { status: 'needs_review', at, note: 'r' } })
        ])
        expect(candidates.map((s) => s.id).sort()).toEqual(['a'])
    })
})

describe('isBlockerResolutionEnabled', () => {
    it('defaults on — kill switch only; GitHub network is gated by githubPrAwareness', () => {
        expect(isBlockerResolutionEnabled({})).toBe(true)
        expect(isBlockerResolutionEnabled({ HAPI_BLOCKER_RESOLUTION: '1' })).toBe(true)
    })

    it('honours explicit off for the whole sweep', () => {
        expect(isBlockerResolutionEnabled({
            GITHUB_TOKEN: 'ghs_test',
            HAPI_BLOCKER_RESOLUTION: '0'
        })).toBe(false)
        expect(isBlockerResolutionEnabled({
            HAPI_BLOCKER_RESOLUTION: 'off'
        })).toBe(false)
    })
})

describe('blockerResolutionCheckIntervalMs', () => {
    it('uses 15m for peer-only and 60m when GitHub checks are on', () => {
        expect(blockerResolutionCheckIntervalMs({ githubChecksEnabled: false }))
            .toBe(BLOCKER_RESOLUTION_PEER_CHECK_INTERVAL_MS)
        expect(blockerResolutionCheckIntervalMs({ githubChecksEnabled: true }))
            .toBe(BLOCKER_RESOLUTION_CHECK_INTERVAL_MS)
        expect(blockerResolutionCheckIntervalMs())
            .toBe(BLOCKER_RESOLUTION_CHECK_INTERVAL_MS)
    })
})

describe('githubPrAwareness gate (githubChecksEnabled)', () => {
    it('never calls fetchGithubIssue when github checks are off', async () => {
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            githubChecksEnabled: false,
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: noSession()
        }
        expect(await evaluateBlockedSession(session(), deps)).toBeNull()
        expect(fetches).toBe(0)
    })

    it('does not auto-clear peer-only blockers when github checks are off (#2992)', async () => {
        const peerId = 'eeeeeeee-ffff-4000-8000-111122223333'
        const blocked = session({
            lastNotify: {
                status: 'blocked',
                at: NOW - 30_000,
                note: `Blocked on peer /sessions/${peerId}`
            }
        })
        let fetches = 0
        const deps: BlockerResolutionDeps = {
            githubChecksEnabled: false,
            fetchGithubIssue: async () => {
                fetches += 1
                return okClosed()
            },
            getSession: (id, namespace) => id === peerId && namespace === 'default'
                ? session({
                    id: peerId,
                    namespace: 'default',
                    lastNotify: { status: 'done', at: NOW, note: null }
                })
                : null
        }
        expect(await evaluateBlockedSession(blocked, deps)).toBeNull()
        expect(fetches).toBe(0)
    })

    it('does not stamp lastCheckedAt while github checks are off (#2967)', async () => {
        const state = createBlockerResolutionSweepState()
        const waiter = session({
            id: 'opt-in-later',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/app#42'
            }
        })
        await runBlockerResolutionSweep({
            sessions: [waiter],
            deps: {
                githubChecksEnabled: false,
                fetchGithubIssue: async () => okClosed(),
                getSession: noSession()
            },
            state,
            now: NOW,
            applyClearance: () => true
        })
        expect(state.lastCheckedAt.has('opt-in-later')).toBe(false)
        let fetches = 0
        const cleared = await runBlockerResolutionSweep({
            sessions: [waiter],
            deps: {
                githubChecksEnabled: true,
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW + 1_000,
            applyClearance: () => true
        })
        expect(fetches).toBe(1)
        expect(cleared).toHaveLength(1)
        expect(state.lastCheckedAt.has('opt-in-later')).toBe(true)
    })

    it('does not apply clearance when awareness flips off during a pending GET (#2967)', async () => {
        let awarenessOn = true
        let releaseHold!: () => void
        const hold = new Promise<void>((resolve) => {
            releaseHold = resolve
        })
        let markEntered!: () => void
        const entered = new Promise<void>((resolve) => {
            markEntered = resolve
        })
        let applyCount = 0
        const waiter = session({
            id: 'opt-out-mid-fetch',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/app#42'
            }
        })
        const sweep = runBlockerResolutionSweep({
            sessions: [waiter],
            deps: {
                githubChecksEnabled: true,
                fetchGithubIssue: async () => {
                    markEntered()
                    await hold
                    return okClosed()
                },
                getSession: noSession()
            },
            state: createBlockerResolutionSweepState(),
            now: NOW,
            isGithubChecksEnabled: () => awarenessOn,
            applyClearance: () => {
                applyCount += 1
                return true
            }
        })
        await entered
        awarenessOn = false
        releaseHold()
        const cleared = await sweep
        expect(cleared).toHaveLength(0)
        expect(applyCount).toBe(0)
        expect(awarenessOn).toBe(false)
    })
})

describe('aggregate GitHub hourly budget (#2967)', () => {
    it('refuses charges once the rolling hour is exhausted and reports reset time', () => {
        const state = createBlockerResolutionSweepState()
        for (let i = 0; i < BLOCKER_RESOLUTION_MAX_GITHUB_PER_HOUR; i += 1) {
            expect(tryConsumeGithubHourlyBudget(state, NOW + i)).toEqual({ ok: true })
        }
        expect(tryConsumeGithubHourlyBudget(state, NOW + 1_000)).toEqual({
            ok: false,
            retryAfter: NOW + BLOCKER_RESOLUTION_GITHUB_HOUR_MS
        })
        // After the window elapses, spend resumes from zero.
        expect(tryConsumeGithubHourlyBudget(
            state,
            NOW + BLOCKER_RESOLUTION_GITHUB_HOUR_MS
        )).toEqual({ ok: true })
        expect(state.githubRequestsInHour).toBe(1)
    })

    it('defers later waiters once the hourly budget is spent without applying clears', async () => {
        const state = createBlockerResolutionSweepState()
        state.githubHourWindowStartedAt = NOW
        state.githubRequestsInHour = BLOCKER_RESOLUTION_MAX_GITHUB_PER_HOUR
        let fetches = 0
        let applies = 0
        const waiter = session({
            id: 'hour-budget',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/app#42'
            }
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [waiter],
            deps: {
                githubChecksEnabled: true,
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW + 5_000,
            applyClearance: () => {
                applies += 1
                return true
            }
        })
        expect(fetches).toBe(0)
        expect(applies).toBe(0)
        expect(cleared).toHaveLength(0)
        expect(state.githubRetryAfter.get(`hour-budget:notify:${NOW - 1}`)?.until)
            .toBe(NOW + BLOCKER_RESOLUTION_GITHUB_HOUR_MS)
    })
})

describe('createGithubIssueFetcher (anonymous item GET)', () => {
    const ref = {
        kind: 'github' as const,
        owner: 'tiann',
        repo: 'hapi',
        number: 987,
        host: 'github.com' as const
    }

    it('GETs the issue anonymously — visibility and state in one request', async () => {
        const calls: Array<{ url: string; authorization: string | null }> = []
        const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers)
            calls.push({ url: String(input), authorization: headers.get('Authorization') })
            return new Response(JSON.stringify({ state: 'closed' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            })
        }) as typeof fetch
        const fetcher = createGithubIssueFetcher({
            fetchImpl,
            repoLastNetworkAt: new Map(),
            now: () => NOW
        })
        expect(await fetcher(ref)).toEqual({ kind: 'ok', state: { state: 'closed' } })
        expect(calls).toHaveLength(1)
        expect(calls[0]!.url).toContain('/repos/tiann/hapi/issues/987')
        expect(calls[0]!.authorization).toBeNull()
    })

    it('treats 404 as miss (private and nonexistent are indistinguishable)', async () => {
        const calls: Array<{ url: string; authorization: string | null }> = []
        const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const headers = new Headers(init?.headers)
            calls.push({ url: String(input), authorization: headers.get('Authorization') })
            return new Response('Not Found', { status: 404 })
        }) as typeof fetch
        const fetcher = createGithubIssueFetcher({
            fetchImpl,
            now: () => NOW
        })
        expect(await fetcher(ref)).toEqual({ kind: 'miss' })
        expect(calls).toHaveLength(1)
        expect(calls[0]!.authorization).toBeNull()
    })

    it('never sends Authorization even if a token exists in the environment', async () => {
        const previous = process.env.GITHUB_TOKEN
        process.env.GITHUB_TOKEN = 'secret-must-not-leak'
        try {
            const calls: Array<{ authorization: string | null }> = []
            const fetchImpl: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
                const headers = new Headers(init?.headers)
                calls.push({ authorization: headers.get('Authorization') })
                return new Response(JSON.stringify({ state: 'open' }), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' }
                })
            }) as typeof fetch
            const fetcher = createGithubIssueFetcher({ fetchImpl, now: () => NOW })
            expect(await fetcher(ref)).toEqual({ kind: 'ok', state: { state: 'open' } })
            expect(calls[0]!.authorization).toBeNull()
        } finally {
            if (previous === undefined) delete process.env.GITHUB_TOKEN
            else process.env.GITHUB_TOKEN = previous
        }
    })

    it('respects per-item cooldown without blocking a sibling issue in the same repo', async () => {
        let calls = 0
        const fetchImpl: typeof fetch = (async () => {
            calls += 1
            return new Response(JSON.stringify({ state: 'closed' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            })
        }) as unknown as typeof fetch
        const itemLastNetworkAt = new Map<string, number>([
            [githubItemKey('tiann', 'hapi', 987), NOW - 1_000]
        ])
        const fetcher = createGithubIssueFetcher({
            fetchImpl,
            itemLastNetworkAt,
            now: () => NOW,
            itemCooldownMs: BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS
        })
        expect(await fetcher(ref)).toEqual({
            kind: 'deferred',
            retryAfter: (NOW - 1_000) + BLOCKER_RESOLUTION_ITEM_COOLDOWN_MS
        })
        expect(calls).toBe(0)
        expect(await fetcher({ ...ref, number: 988 })).toEqual({
            kind: 'ok',
            state: { state: 'closed' }
        })
        expect(calls).toBe(1)
        // Legacy alias still accepted.
        expect(githubRepoKey('tiann', 'hapi')).toBe('tiann/hapi')
    })

    it('reports rate_limited on 403/429 and invokes onRateLimited', async () => {
        let notified = 0
        const fetch429 = (async () => new Response('slow down', { status: 429 })) as unknown as typeof fetch
        const fetcher = createGithubIssueFetcher({
            fetchImpl: fetch429,
            onRateLimited: () => {
                notified += 1
            },
            now: () => NOW
        })
        expect(await fetcher(ref)).toEqual({ kind: 'rate_limited' })
        expect(notified).toBe(1)
    })

    it('surfaces X-RateLimit-Reset as rate_limited.retryAfter when present', async () => {
        const resetSec = Math.floor((NOW + 90_000) / 1000)
        const fetch429 = (async () => new Response('slow down', {
            status: 429,
            headers: { 'X-RateLimit-Reset': String(resetSec) }
        })) as unknown as typeof fetch
        const fetcher = createGithubIssueFetcher({
            fetchImpl: fetch429,
            now: () => NOW
        })
        expect(await fetcher(ref)).toEqual({
            kind: 'rate_limited',
            retryAfter: resetSec * 1000
        })
        expect(githubRateLimitRetryAfterMs(
            new Response('', { headers: { 'Retry-After': '12' } }),
            NOW
        )).toBe(NOW + 12_000)
    })

    it('times out a stalled GitHub GET so the sweep can reach later GitHub candidates', async () => {
        // Peer auto-clear is deferred (#2992); the timeout still must free
        // the tick budget for the next GitHub waiter instead of hanging.
        expect(BLOCKER_RESOLUTION_GITHUB_TIMEOUT_MS).toBe(8_000)
        const state = createBlockerResolutionSweepState()
        const stalled = session({
            id: 'github-stall',
            lastNotify: {
                status: 'blocked',
                at: NOW - 2,
                note: 'Waiting on acme/slow#1'
            }
        })
        const nextGh = session({
            id: 'github-next',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/fast#2'
            }
        })
        let fetchUrls: string[] = []
        const fetcher = createGithubIssueFetcher({
            itemLastNetworkAt: state.itemLastNetworkAt,
            now: () => NOW,
            timeoutMs: 30,
            fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input)
                fetchUrls.push(url)
                if (url.includes('/slow/')) {
                    await new Promise<void>((resolve, reject) => {
                        const t = setTimeout(() => resolve(), 500)
                        init?.signal?.addEventListener('abort', () => {
                            clearTimeout(t)
                            reject(new DOMException('aborted', 'AbortError'))
                        })
                    })
                }
                // Ordinary issue close needs state_reason=completed (#2994).
                return new Response(JSON.stringify({
                    state: 'closed',
                    state_reason: 'completed'
                }), { status: 200 })
            }) as typeof fetch
        })
        const cleared = await runBlockerResolutionSweep({
            sessions: [stalled, nextGh],
            deps: {
                fetchGithubIssue: fetcher,
                getSession: noSession()
            },
            state,
            now: NOW,
            maxPerTick: 2,
            applyClearance: () => true
        })
        expect(fetchUrls.some((u) => u.includes('/fast/'))).toBe(true)
        expect(cleared.some((c) => c.sessionId === 'github-next')).toBe(true)
    })

    it('aborts when the response body stalls after headers arrive', async () => {
        let bodyStarted = false
        const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
            const stream = new ReadableStream({
                start(controller) {
                    bodyStarted = true
                    // Never enqueue — wait for abort.
                    init?.signal?.addEventListener('abort', () => {
                        try {
                            controller.error(new DOMException('aborted', 'AbortError'))
                        } catch {
                            // already closed
                        }
                    })
                }
            })
            return new Response(stream, {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            })
        }) as typeof fetch
        const fetcher = createGithubIssueFetcher({
            fetchImpl,
            now: () => NOW,
            timeoutMs: 40,
            itemLastNetworkAt: new Map()
        })
        const started = Date.now()
        expect(await fetcher(ref)).toEqual({ kind: 'miss' })
        expect(bodyStarted).toBe(true)
        expect(Date.now() - started).toBeLessThan(500)
    })
})

describe('checkBlockerReference', () => {
    it('routes github refs and fail-closes session refs (#2992)', async () => {
        expect(await checkBlockerReference(
            { kind: 'github', owner: 'a', repo: 'b', number: 1, host: 'github.com' },
            {
                fetchGithubIssue: async () => okOpen(),
                getSession: noSession()
            },
            'default'
        )).toBe('open')

        // Peer auto-clear deferred — session refs never resolve here.
        expect(await checkBlockerReference(
            { kind: 'session', sessionId: 'x' },
            {
                fetchGithubIssue: async () => ({ kind: 'miss' }),
                getSession: (_id, namespace) => namespace === 'default'
                    ? session({
                        lastNotify: { status: 'completed', at: NOW, note: null }
                    })
                    : null
            },
            'default'
        )).toBe('unknown')
    })
})

describe('resolution hint dropped when dependency reopens (#2967)', () => {
    it('clears a published hint when a fresh lookup reports the dependency open', async () => {
        const state = createBlockerResolutionSweepState()
        const blocked = session({
            id: 'hinted-reopen',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1'
            },
            blockerResolutionHint: {
                at: NOW - 10_000,
                reason: 'auto-resolved:acme/one#1: appears resolved',
                observedAt: NOW - 1,
                observedKey: `notify:${NOW - 1}`,
                observedStatus: 'blocked',
                observedNote: 'Waiting on acme/one#1',
                id: '11111111-1111-4111-8111-111111111111',
                reopenable: true
            }
        })
        const clearedHints: string[] = []
        const applied = await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: async () => okOpen(),
                getSession: noSession()
            },
            state,
            now: NOW,
            intervalMs: 0,
            applyClearance: () => true,
            clearHint: (sessionId) => {
                clearedHints.push(sessionId)
            }
        })
        expect(applied).toHaveLength(0)
        expect(clearedHints).toEqual(['hinted-reopen'])
    })

    it('keeps a stale issue hint visible when the session cooldown skips revalidation', async () => {
        const state = createBlockerResolutionSweepState()
        state.lastCheckedAt.set('hinted-cooldown', NOW - 1_000)
        const blocked = session({
            id: 'hinted-cooldown',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1'
            },
            blockerResolutionHint: {
                at: NOW - BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS - 1,
                reason: 'auto-resolved:acme/one#1: appears resolved',
                observedAt: NOW - 1,
                observedKey: `notify:${NOW - 1}`,
                observedStatus: 'blocked',
                observedNote: 'Waiting on acme/one#1',
                id: '11111111-1111-4111-8111-111111111111',
                reopenable: true
            }
        })
        const clearedHints: string[] = []
        let fetches = 0
        await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            intervalMs: 60 * 60 * 1000,
            applyClearance: () => true,
            clearHint: (sessionId) => {
                clearedHints.push(sessionId)
            }
        })
        expect(fetches).toBe(0)
        expect(clearedHints).toEqual([])
        expect(blocked.blockerResolutionHint?.id).toBe('11111111-1111-4111-8111-111111111111')
    })

    it('keeps a stale issue hint visible when global GitHub backoff skips revalidation', async () => {
        const state = createBlockerResolutionSweepState()
        state.githubRateLimitedUntil = NOW + 60_000
        const blocked = session({
            id: 'hinted-backoff',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1'
            },
            blockerResolutionHint: {
                at: NOW - BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS - 1,
                reason: 'auto-resolved:acme/one#1: appears resolved',
                observedAt: NOW - 1,
                observedKey: `notify:${NOW - 1}`,
                observedStatus: 'blocked',
                observedNote: 'Waiting on acme/one#1',
                id: '11111111-1111-4111-8111-111111111111',
                reopenable: true
            }
        })
        const clearedHints: string[] = []
        let fetches = 0
        await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: async () => {
                    fetches += 1
                    return okClosed()
                },
                getSession: noSession()
            },
            state,
            now: NOW,
            intervalMs: 0,
            applyClearance: () => true,
            clearHint: (sessionId) => {
                clearedHints.push(sessionId)
            }
        })
        expect(fetches).toBe(0)
        expect(clearedHints).toEqual([])
        expect(blocked.blockerResolutionHint?.id).toBe('11111111-1111-4111-8111-111111111111')
    })

    it('keeps a merge-backed hint through the session cooldown after the TTL', async () => {
        const state = createBlockerResolutionSweepState()
        state.lastCheckedAt.set('hinted-merge', NOW - 1_000)
        const blocked = session({
            id: 'hinted-merge',
            lastNotify: {
                status: 'blocked',
                at: NOW - 1,
                note: 'Waiting on acme/one#1'
            },
            blockerResolutionHint: {
                at: NOW - BLOCKER_RESOLUTION_VERDICT_CACHE_TTL_MS - 1,
                reason: 'auto-resolved:acme/one#1: appears resolved',
                observedAt: NOW - 1,
                observedKey: `notify:${NOW - 1}`,
                observedStatus: 'blocked',
                observedNote: 'Waiting on acme/one#1',
                id: '11111111-1111-4111-8111-111111111111',
                reopenable: false
            }
        })
        const clearedHints: string[] = []
        await runBlockerResolutionSweep({
            sessions: [blocked],
            deps: {
                fetchGithubIssue: async () => okClosed(),
                getSession: noSession()
            },
            state,
            now: NOW,
            intervalMs: 60 * 60 * 1000,
            applyClearance: () => true,
            clearHint: (sessionId) => {
                clearedHints.push(sessionId)
            }
        })
        expect(clearedHints).toEqual([])
    })
})
