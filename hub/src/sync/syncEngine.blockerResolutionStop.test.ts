import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import {
    createConfiguration,
    resetConfigurationForTests
} from '../configuration'
import { SyncEngine } from './syncEngine'
import type { SessionCache } from './sessionCache'

/**
 * Soup added `blockerResolutionStopped` (entry + pre-apply) without a red/green.
 * These tests own that guard for upstream: stop() must prevent clearances even
 * when a sweep is already awaiting a GitHub check (#2970 / #2971 teardown class).
 */
describe('SyncEngine blocker-resolution stop guard (#2966)', () => {
    const NAMESPACE = 'default'
    const NOW = 1_700_000_000_000
    let store: Store
    let engine: SyncEngine
    let previousFetch: typeof globalThis.fetch | undefined
    let previousAwareness: string | undefined
    let previousHome: string | undefined
    let homeDir = ''

    function cache(): SessionCache {
        return (engine as unknown as { sessionCache: SessionCache }).sessionCache
    }

    function reconcile(): Promise<void> {
        return (engine as unknown as {
            reconcileBlockerResolutions: () => Promise<void>
        }).reconcileBlockerResolutions()
    }

    function agentFooterMessage(footer: Record<string, unknown>) {
        return {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify(footer)}`
                        }]
                    }
                }
            }
        }
    }

    function insertBlockedOnPeer(peerId: string): string {
        const peer = cache().getOrCreateSession(
            peerId,
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        const blocked = cache().getOrCreateSession(
            'blocked-on-peer',
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        const waitAt = NOW - 30_000
        const note = `Blocked on peer /sessions/${peer.id}`
        // Hub-observed arrival times are required for cross-session peer
        // clearance (runner clocks can skew). Stamp them in wait-then-done
        // order so the happy path matches production ingest.
        cache().setSessionLastNotify(blocked.id, {
            status: 'blocked',
            at: waitAt,
            note,
            receivedAt: waitAt
        })
        // Matching transcript footer - Approach recover needs status+at.
        store.messages.addMessage(
            blocked.id,
            agentFooterMessage({
                version: 1,
                status: 'blocked',
                action: note,
                summary: note
            }),
            undefined,
            undefined,
            waitAt,
            waitAt
        )
        cache().setSessionLastNotify(peer.id, {
            status: 'done',
            at: NOW,
            note: null,
            receivedAt: NOW
        })
        // Peer completion footer without action - done+action means follow-up.
        store.messages.addMessage(
            peer.id,
            agentFooterMessage({
                version: 1,
                status: 'done',
                summary: 'shipped'
            }),
            undefined,
            undefined,
            NOW,
            NOW
        )
        // Eligible recorded provenance: delivered hub_prompt closed after the
        // wait (confirm+close alone is not a producing-turn link - #2967).
        const turnStart = waitAt + 1_000
        store.turns.open(peer.id, NAMESPACE, turnStart, 'hub_prompt')
        store.messages.addMessage(
            peer.id,
            { role: 'user', content: { type: 'text', text: 'go' } },
            'peer-prompt',
            undefined,
            turnStart,
            turnStart
        )
        store.messages.markMessagesInvoked(peer.id, ['peer-prompt'], turnStart + 500)
        store.turns.close(peer.id, NOW + 100, 'idle')
        // Live-cache alternate path (idle + confirmed turn bounds).
        Object.assign(peer, {
            thinking: false,
            thinkingConfirmed: true,
            activeTurnStartedAt: turnStart
        })
        return blocked.id
    }

    function insertBlockedOnGithub(): string {
        const blocked = cache().getOrCreateSession(
            'blocked-on-gh',
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        const waitAt = NOW - 30_000
        const note = 'Waiting on https://github.com/tiann/hapi/pull/987'
        cache().setSessionLastNotify(blocked.id, {
            status: 'blocked',
            at: waitAt,
            note
        })
        store.messages.addMessage(
            blocked.id,
            agentFooterMessage({
                version: 1,
                status: 'blocked',
                action: note,
                summary: note
            }),
            undefined,
            undefined,
            waitAt,
            waitAt
        )
        return blocked.id
    }

    beforeEach(() => {
        store = new Store(':memory:')
        engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        previousFetch = globalThis.fetch
        previousAwareness = process.env.HAPI_GITHUB_PR_AWARENESS
        previousHome = process.env.HAPI_HOME
    })

    afterEach(() => {
        engine.stop()
        if (previousFetch) globalThis.fetch = previousFetch
        if (previousAwareness === undefined) delete process.env.HAPI_GITHUB_PR_AWARENESS
        else process.env.HAPI_GITHUB_PR_AWARENESS = previousAwareness
        if (previousHome === undefined) delete process.env.HAPI_HOME
        else process.env.HAPI_HOME = previousHome
        if (homeDir) {
            resetConfigurationForTests(homeDir)
            rmSync(homeDir, { recursive: true, force: true })
            homeDir = ''
        } else {
            resetConfigurationForTests()
        }
    })

    it('does not apply a GitHub clearance after stop() (entry guard)', async () => {
        homeDir = mkdtempSync(join(tmpdir(), 'hapi-blocker-stop-entry-'))
        process.env.HAPI_HOME = homeDir
        process.env.HAPI_GITHUB_PR_AWARENESS = '1'
        resetConfigurationForTests()
        await createConfiguration()
        globalThis.fetch = (async () => new Response(
            JSON.stringify({
                state: 'closed',
                pull_request: { merged_at: '2026-01-01T00:00:00Z' }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as unknown as typeof fetch
        const blockedId = insertBlockedOnGithub()
        engine.stop()
        await reconcile()
        expect(cache().getSession(blockedId)?.blockedAck).toBeFalsy()
        expect(cache().getSession(blockedId)?.blockerResolutionHint).toBeFalsy()
        expect(store.sessions.getSession(blockedId)?.blockedAckAt ?? null).toBeNull()
    })

    it('publishes an advisory hint (not an ack) when stop() has not been called', async () => {
        homeDir = mkdtempSync(join(tmpdir(), 'hapi-blocker-stop-clear-'))
        process.env.HAPI_HOME = homeDir
        process.env.HAPI_GITHUB_PR_AWARENESS = '1'
        resetConfigurationForTests()
        await createConfiguration()
        globalThis.fetch = (async () => new Response(
            JSON.stringify({
                state: 'closed',
                pull_request: { merged_at: '2026-01-01T00:00:00Z' }
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as unknown as typeof fetch
        const blockedId = insertBlockedOnGithub()
        await reconcile()
        // Advisory ruling: inference proposes, human disposes — no auto-ack.
        expect(cache().getSession(blockedId)?.blockedAck).toBeFalsy()
        expect(cache().getSession(blockedId)?.blockerResolutionHint).toBeTruthy()
        expect(store.sessions.getSession(blockedId)?.blockedAckAt ?? null).toBeNull()
    })

    it('does not auto-clear a peer wait even when the cited session completed (#2992)', async () => {
        // Peer auto-clear deferred - keep the badge; manual acknowledgement.
        const peerId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
        const blockedId = insertBlockedOnPeer(peerId)
        await reconcile()
        expect(cache().getSession(blockedId)?.blockedAck).toBeFalsy()
    })

    it('does not auto-clear a peer wait after cited session merge into survivor (#2992)', async () => {
        const oldPeerId = 'dddddddd-eeee-4fff-8000-111122223333'
        const survivorId = 'eeeeeeee-ffff-4000-8111-222233334444'
        const survivor = cache().getOrCreateSession(
            survivorId,
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        store.sessionRedirects.record(oldPeerId, survivor.id, NAMESPACE, NOW - 5_000)
        const blocked = cache().getOrCreateSession(
            'blocked-merged-peer',
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        const waitAt = NOW - 30_000
        const note = `Blocked on peer /sessions/${oldPeerId}`
        cache().setSessionLastNotify(blocked.id, {
            status: 'blocked',
            at: waitAt,
            note,
            receivedAt: waitAt
        })
        store.messages.addMessage(
            blocked.id,
            agentFooterMessage({
                version: 1,
                status: 'blocked',
                action: note,
                summary: note
            }),
            undefined,
            undefined,
            waitAt,
            waitAt
        )
        const turnStart = waitAt + 1_000
        const oldPeer = cache().getOrCreateSession(
            oldPeerId,
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        store.turns.open(oldPeer.id, NAMESPACE, turnStart, 'hub_prompt')
        store.messages.addMessage(
            oldPeer.id,
            { role: 'user', content: { type: 'text', text: 'go' } },
            'merged-peer-prompt',
            undefined,
            turnStart,
            turnStart
        )
        store.messages.markMessagesInvoked(oldPeer.id, ['merged-peer-prompt'], turnStart + 500)
        store.messages.addMessage(
            oldPeer.id,
            agentFooterMessage({
                version: 1,
                status: 'done',
                summary: 'shipped'
            }),
            undefined,
            undefined,
            NOW,
            NOW
        )
        store.turns.close(oldPeer.id, NOW + 50, 'idle')
        cache().setSessionLastNotify(oldPeer.id, {
            status: 'done',
            at: NOW,
            note: null,
            receivedAt: NOW
        })
        store.turns.transferSession(oldPeer.id, survivor.id, NOW + 100)
        store.messages.mergeSessionMessages(oldPeer.id, survivor.id)
        cache().setSessionLastNotify(survivor.id, {
            status: 'done',
            at: NOW,
            note: null,
            receivedAt: NOW
        })
        Object.assign(survivor, {
            thinking: false,
            thinkingConfirmed: true,
            activeTurnStartedAt: turnStart
        })
        await reconcile()
        expect(cache().getSession(blocked.id)?.blockedAck).toBeFalsy()
    })

    it('does not clear when only an undelivered hub_prompt turn exists before a delayed done', async () => {
        // Keeps the badge for peer waits; also documents that undelivered
        // hub_prompt is not provenance even if peer auto-clear returns (#2992).
        const peerId = 'cccccccc-dddd-4eee-8fff-000011112222'
        const peer = cache().getOrCreateSession(
            peerId,
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        const blocked = cache().getOrCreateSession(
            'blocked-undelivered-prompt',
            { path: '/tmp/p', host: 'h', lifecycleState: 'idle' },
            null,
            NAMESPACE
        )
        const waitAt = NOW - 30_000
        const note = `Blocked on peer /sessions/${peer.id}`
        cache().setSessionLastNotify(blocked.id, {
            status: 'blocked',
            at: waitAt,
            note,
            receivedAt: waitAt
        })
        store.messages.addMessage(
            blocked.id,
            agentFooterMessage({
                version: 1,
                status: 'blocked',
                action: note,
                summary: note
            }),
            undefined,
            undefined,
            waitAt,
            waitAt
        )
        // Queued prompt after wait, cancelled before delivery.
        store.turns.open(peer.id, NAMESPACE, waitAt + 1_000, 'hub_prompt')
        store.turns.close(peer.id, waitAt + 2_000, 'idle')
        // Delayed done arrives after the cancelled void.
        const doneAt = NOW
        cache().setSessionLastNotify(peer.id, {
            status: 'done',
            at: doneAt,
            note: null,
            receivedAt: doneAt
        })
        store.messages.addMessage(
            peer.id,
            agentFooterMessage({
                version: 1,
                status: 'done',
                summary: 'shipped'
            }),
            undefined,
            undefined,
            doneAt,
            doneAt
        )

        await reconcile()
        expect(cache().getSession(blocked.id)?.blockedAck).toBeFalsy()
    })

    it('does not apply a clearance resolved after stop() mid-await (pre-apply guard)', async () => {
        homeDir = mkdtempSync(join(tmpdir(), 'hapi-blocker-stop-'))
        process.env.HAPI_HOME = homeDir
        process.env.HAPI_GITHUB_PR_AWARENESS = '1'
        resetConfigurationForTests()
        await createConfiguration()

        const blockedId = insertBlockedOnGithub()
        let release!: (response: Response) => void
        const gate = new Promise<Response>((resolve) => {
            release = resolve
        })
        let fetchStarted!: () => void
        const fetchStartedGate = new Promise<void>((resolve) => {
            fetchStarted = resolve
        })
        globalThis.fetch = (async () => {
            fetchStarted()
            return gate
        }) as unknown as typeof fetch

        const pending = reconcile()
        // Sweep yields via setImmediate before evaluate - wait until the
        // mocked GET has actually started, then stop mid-await.
        await fetchStartedGate
        engine.stop()
        // Close the store before the pending GET resolves - the sweep must
        // not re-read SQLite for footer recovery / apply ordering.
        store.close()
        release(new Response(JSON.stringify({
            state: 'closed',
            pull_request: { merged_at: '2026-01-01T00:00:00Z' }
        }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
        }))
        await pending

        // Cache may still hold the pre-stop session; durable ack must stay absent.
        expect(cache().getSession(blockedId)?.blockedAck).toBeFalsy()
    })
})
