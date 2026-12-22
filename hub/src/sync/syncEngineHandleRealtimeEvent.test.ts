import { afterEach, describe, expect, it } from 'bun:test'
import { WORK_GRAPH_MAX_SUMMARY } from '@hapi/protocol'
import type { Metadata, SessionPatch, SyncEvent } from '@hapi/protocol/types'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SessionCache } from './sessionCache'
import { SyncEngine } from './syncEngine'

// stop() before close so the 5s inactivity tick cannot outlive the store
// and throw "Cannot use a closed database" between tests (tiann/hapi#2970).
const liveEngines: Array<{ engine: SyncEngine; store: Store }> = []
afterEach(() => {
    for (const { engine, store } of liveEngines.splice(0)) {
        engine.stop()
        store.close()
    }
})

function trackEngine(store: Store, engine: SyncEngine): SyncEngine {
    liveEngines.push({ engine, store })
    return engine
}

/**
 * Regression guard for the in-place-mutation interaction between
 * `SessionCache.applySessionPatch` and `SyncEngine.handleRealtimeEvent`'s
 * dedup trigger.
 *
 * `applySessionPatch` MUTATES the cached Session in place (it reassigns
 * `session.metadata = patch.metadata.value`). The dedup-on-metadata-change
 * branch in `handleRealtimeEvent` needs to compare BEFORE and AFTER agent
 * session IDs to decide whether to trigger `deduplicateByAgentSessionId`.
 * Without snapshotting the metadata reference before the mutation, `before`
 * and `after` resolve to the SAME object reference, `hasSameAgentSessionIds`
 * is always true, and dedup silently never fires on the fast path. The
 * legacy `refreshSession` path got dedup for free because it REPLACED the
 * cache entry with a new Session object, leaving the pre-refresh reference
 * intact for the comparator.
 *
 * This was a real regression introduced by the refetch-storm fix
 * (#884 second half) — the fast-path replaced the refresh-then-broadcast
 * path for the four CLI emit-sites including the `update-metadata` RPC
 * handler, which is exactly where a Cursor session id change would land
 * (CLI resume re-stamps `metadata.cursorSessionId`).
 */
describe('SyncEngine.handleRealtimeEvent dedup-on-metadata-change', () => {
    function makeEngine(): { engine: SyncEngine; cache: SessionCache; dedupCalls: string[] } {
        const store = new Store(':memory:')
        const engine = trackEngine(store, new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        ))
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        const dedupCalls: string[] = []
        const originalDedup = cache.deduplicateByAgentSessionId.bind(cache)
        cache.deduplicateByAgentSessionId = async (sessionId: string) => {
            dedupCalls.push(sessionId)
            // Do not actually run dedup; we only need to assert the trigger
            // fired. Running the real merge logic would require additional
            // store fixtures and is covered by sessionCache tests.
            void originalDedup
        }
        return { engine, cache, dedupCalls }
    }

    it('triggers dedup when a structured metadata patch changes the agent session id', () => {
        const { engine, cache, dedupCalls } = makeEngine()

        const created = cache.getOrCreateSession(
            'cursor-session-fast-path',
            { path: '/tmp', host: 'h', flavor: 'cursor', cursorSessionId: 'cursor-old' },
            null,
            'default'
        )

        const patch: SessionPatch = {
            metadata: {
                version: created.metadataVersion + 1,
                value: {
                    path: '/tmp',
                    host: 'h',
                    flavor: 'cursor',
                    cursorSessionId: 'cursor-new'
                }
            }
        }

        const event: SyncEvent = {
            type: 'session-updated',
            sessionId: created.id,
            data: patch
        }
        engine.handleRealtimeEvent(event)

        expect(dedupCalls).toEqual([created.id])
        expect(cache.getSession(created.id)?.metadata?.cursorSessionId).toBe('cursor-new')
    })

    it('does not trigger dedup when the patch leaves agent session ids unchanged', () => {
        const { engine, cache, dedupCalls } = makeEngine()

        const created = cache.getOrCreateSession(
            'cursor-session-fast-path-noop',
            { path: '/tmp', host: 'h', flavor: 'cursor', cursorSessionId: 'cursor-stable' },
            null,
            'default'
        )

        // A todos patch carries no metadata and must NOT trigger dedup.
        const event: SyncEvent = {
            type: 'session-updated',
            sessionId: created.id,
            data: { todos: { version: 1, value: [] } } satisfies SessionPatch
        }
        engine.handleRealtimeEvent(event)

        expect(dedupCalls).toEqual([])
    })

    it('does not trigger dedup when a Kimi id changes, including on a row without a flavor', () => {
        const { engine, cache, dedupCalls } = makeEngine()

        for (const flavor of ['kimi', undefined] as const) {
            const created = cache.getOrCreateSession(
                `kimi-id-change-${flavor ?? 'legacy'}`,
                { path: '/tmp', host: 'h', machineId: 'm1', flavor, kimiSessionId: 'kimi-old' },
                null,
                'default'
            )
            engine.handleRealtimeEvent({
                type: 'session-updated',
                sessionId: created.id,
                data: {
                    metadata: {
                        version: created.metadataVersion + 1,
                        value: { path: '/tmp', host: 'h', machineId: 'm1', flavor, kimiSessionId: 'kimi-new' }
                    }
                } satisfies SessionPatch
            })
            expect(cache.getSession(created.id)?.metadata?.kimiSessionId).toBe('kimi-new')
        }

        // A Kimi row never enters native id dedup, so a stale id of another
        // flavor changing on it is not a trigger either.
        const kimi = cache.getOrCreateSession(
            'kimi-stale-codex-change',
            { path: '/tmp', host: 'h', machineId: 'm1', flavor: 'kimi', kimiSessionId: 'kimi-1', codexSessionId: 'codex-old' },
            null,
            'default'
        )
        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: kimi.id,
            data: {
                metadata: {
                    version: kimi.metadataVersion + 1,
                    value: { path: '/tmp', host: 'h', machineId: 'm1', flavor: 'kimi', kimiSessionId: 'kimi-1', codexSessionId: 'codex-new' }
                }
            } satisfies SessionPatch
        })

        expect(dedupCalls).toEqual([])
    })

    it('triggers dedup when a patch records a machine id or runtime binding without changing the native id', () => {
        const { engine, cache, dedupCalls } = makeEngine()
        const base = { path: '/tmp', host: 'h', flavor: 'codex', codexSessionId: 'thread-1' }
        const created = cache.getOrCreateSession('codex-machine-late', base, null, 'default')
        const withMachine = { ...base, machineId: 'm1' }
        const patch = (version: number, value: Metadata): SyncEvent => ({
            type: 'session-updated',
            sessionId: created.id,
            data: { metadata: { version, value } } satisfies SessionPatch
        })

        engine.handleRealtimeEvent(patch(created.metadataVersion + 1, withMachine))
        expect(dedupCalls).toEqual([created.id])

        const bound = {
            ...withMachine,
            codexRuntime: { kind: 'attached' as const, bindingId: '00000000-0000-4000-8000-000000000001', state: 'attached' as const }
        }
        engine.handleRealtimeEvent(patch(created.metadataVersion + 2, bound))
        expect(dedupCalls).toEqual([created.id, created.id])

        // A stale id of another flavor does not change the identity a codex row
        // is matched by.
        engine.handleRealtimeEvent(patch(created.metadataVersion + 3, { ...bound, claudeSessionId: 'stale' }))
        expect(dedupCalls).toEqual([created.id, created.id])
    })

    it('triggers dedup on the legacy refresh fallback path (no patch data)', () => {
        // Tighten the contract for the legacy refresh-from-DB branch:
        // a no-`data` session-updated event still needs to fire dedup
        // when the DB read surfaces a new agent session id. The shared
        // `beforeMetadata` snapshot covers both branches, this guards
        // against a refactor breaking the legacy path.
        const { engine, cache, dedupCalls } = makeEngine()

        const created = cache.getOrCreateSession(
            'cursor-session-legacy-path',
            { path: '/tmp', host: 'h', flavor: 'cursor', cursorSessionId: 'cursor-legacy-old' },
            null,
            'default'
        )

        // Persist a metadata change to the DB without going through the
        // cache mutation path, so refreshSession's DB read picks up the
        // new value when handleRealtimeEvent fires.
        const updateResult = (engine as unknown as { store: Store }).store.sessions.updateSessionMetadata(
            created.id,
            { path: '/tmp', host: 'h', flavor: 'cursor', cursorSessionId: 'cursor-legacy-new' },
            created.metadataVersion,
            'default',
            { touchUpdatedAt: false }
        )
        expect(updateResult.result).toBe('success')

        const event: SyncEvent = {
            type: 'session-updated',
            sessionId: created.id
        }
        engine.handleRealtimeEvent(event)

        expect(dedupCalls).toEqual([created.id])
    })
})

describe('SyncEngine.handleRealtimeEvent native id dedup outcome', () => {
    it('keeps duplicates apart when a metadata patch changes no native id', async () => {
        const store = new Store(':memory:')
        const engine = trackEngine(store, new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never))
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        const base = { path: '/tmp', host: 'h', machineId: 'm1', flavor: 'codex', codexSessionId: 'thread-shared' }
        const first = cache.getOrCreateSession('name-only-1', base, null, 'default')
        const second = cache.getOrCreateSession('name-only-2', base, null, 'default')

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: second.id,
            data: {
                metadata: {
                    version: second.metadataVersion + 1,
                    value: { ...base, name: 'renamed' }
                }
            }
        })
        // A name-only patch must not make either duplicate merge away. The
        // engine starts dedup without awaiting it, so give a triggered pass
        // time to run before asserting that nothing merged.
        await new Promise((resolve) => setTimeout(resolve, 50))

        expect(cache.getSession(first.id)).toBeDefined()
        expect(cache.getSession(second.id)).toBeDefined()
    })

    it('merges duplicates when a metadata patch only records the missing machine id', async () => {
        const store = new Store(':memory:')
        const engine = trackEngine(store, new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never))
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        const base = { path: '/tmp', host: 'h', flavor: 'codex', codexSessionId: 'thread-shared' }
        const first = cache.getOrCreateSession('machine-late-1', { ...base, machineId: 'm1' }, null, 'default')
        const second = cache.getOrCreateSession('machine-late-2', base, null, 'default')

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: second.id,
            data: {
                metadata: {
                    version: second.metadataVersion + 1,
                    value: { ...base, machineId: 'm1' }
                }
            }
        })
        await new Promise((resolve) => setTimeout(resolve, 50))

        expect([first, second].filter((row) => cache.getSession(row.id))).toHaveLength(1)
    })
})

describe('SyncEngine.handleRealtimeEvent notify → work-graph ingest', () => {
    function makeEngine(): { engine: SyncEngine; store: Store } {
        const store = new Store(':memory:')
        const engine = trackEngine(store, new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        ))
        engine.setHubOwnerUserId(7)
        return { engine, store }
    }

    it('captures AGENT_NOTIFY_SUMMARY from message-received (display cannot gate)', () => {
        const { engine, store } = makeEngine()
        const session = store.sessions.getOrCreateSession(
            'notify-wiring',
            { path: '/tmp', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        // Ensure cache has the session for ingest namespace/flavor lookup.
        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: session.id
        })

        const messageTs = 1_660_000_000_000
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: 'msg-wire-1',
                seq: 1,
                localId: null,
                createdAt: messageTs,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: 'Done.\n\nAGENT_NOTIFY_SUMMARY {"status":"done","summary":"Wired through engine","project":"hapi"}'
                                }]
                            }
                        }
                    }
                }
            }
        })

        const rows = store.workGraph.listByRelatedSession('default', session.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]!.summary).toBe('Wired through engine')
        expect(rows[0]!.ts).toBe(messageTs)
        expect(rows[0]!.provenance).toBe('AGENT_NOTIFY_SUMMARY')
        expect(rows[0]!.payloadJson).toMatchObject({ status: 'done' })
    })

    function footerEvent(
        sessionId: string,
        id: string,
        seq: number,
        createdAt: number,
        status: string
    ): SyncEvent {
        return {
            type: 'message-received',
            sessionId,
            message: {
                id,
                seq,
                localId: null,
                createdAt,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: `Update.\n\nAGENT_NOTIFY_SUMMARY {"status":"${status}","summary":"s-${status}","project":"hapi"}`
                                }]
                            }
                        }
                    }
                }
            }
        } as SyncEvent
    }

    it('a replayed older footer does not restore a blocker the newer one closed', () => {
        // Through LIVE ingestion, which is the only path that supplies a `seq`
        // — a store/cache test without one cannot see this at all.
        //
        // `seq` is allocated MAX(seq)+1 at insertion, so a footer Claude
        // replays AFTER a newer one carries a HIGHER seq while being older in
        // fact. Ordering footers against each other by seq therefore let the
        // stale `blocked` win and put an answered session back into Blocked.
        // Two footers share one runner clock, so between them authorship time
        // is authoritative; seq is only for comparing a footer to a
        // hub-stamped reply.
        const { engine, store } = makeEngine()
        const session = store.sessions.getOrCreateSession(
            'notify-replay-order',
            { path: '/tmp', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: session.id })

        const blockedAt = 1_660_000_000_000
        // The agent reported blocked, then reported done ten seconds later.
        engine.handleRealtimeEvent(footerEvent(session.id, 'm-1', 1, blockedAt, 'blocked'))
        engine.handleRealtimeEvent(footerEvent(session.id, 'm-2', 2, blockedAt + 10_000, 'done'))
        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('done')

        // Now the older `blocked` turn is replayed, keeping its original
        // timestamp but landing at a higher insertion seq.
        engine.handleRealtimeEvent(footerEvent(session.id, 'm-3', 3, blockedAt, 'blocked'))

        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('done')
    })

    it('still accepts a genuinely newer footer through live ingestion', () => {
        // Positive control: the guard above must not simply freeze the footer.
        const { engine, store } = makeEngine()
        const session = store.sessions.getOrCreateSession(
            'notify-replay-forward',
            { path: '/tmp', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: session.id })

        const base = 1_660_000_000_000
        engine.handleRealtimeEvent(footerEvent(session.id, 'f-1', 1, base, 'done'))
        engine.handleRealtimeEvent(footerEvent(session.id, 'f-2', 2, base + 5_000, 'blocked'))

        expect(store.sessions.getSession(session.id)?.lastNotifyStatus).toBe('blocked')
    })

    it('does not ingest when the footer is missing', () => {
        const { engine, store } = makeEngine()
        const session = store.sessions.getOrCreateSession(
            'notify-wiring-none',
            { path: '/tmp', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: session.id })
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: 'msg-wire-none',
                seq: 1,
                localId: null,
                createdAt: Date.now(),
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text', text: 'No footer here.' }] }
                        }
                    }
                }
            }
        })
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(0)
    })

    it('captures notify footers from AGY agy_message envelopes', () => {
        const { engine, store } = makeEngine()
        const session = store.sessions.getOrCreateSession(
            'notify-wiring-agy',
            { path: '/tmp', host: 'h', flavor: 'agy' },
            null,
            'default'
        )
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: session.id })
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: 'msg-wire-agy',
                seq: 1,
                localId: null,
                createdAt: 1_670_000_000_000,
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'agy_message',
                            content: 'PINGOK\n\nAGENT_NOTIFY_SUMMARY {"status":"done","summary":"AGY footer","agent":"forged-peer"}'
                        }
                    }
                }
            }
        })

        const rows = store.workGraph.listByRelatedSession('default', session.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]!.summary).toBe('AGY footer')
        expect(rows[0]!.principal).toEqual({
            kind: 'agent',
            id: `session:${session.id}`,
            on_behalf_of: '7'
        })
        expect(rows[0]!.payloadJson).toMatchObject({ agent: 'forged-peer' })
    })

    it('does not persist footer summary beyond WORK_GRAPH_MAX_SUMMARY (S4)', () => {
        const { engine, store } = makeEngine()
        const session = store.sessions.getOrCreateSession(
            'notify-wiring-bound',
            { path: '/tmp', host: 'h', flavor: 'claude' },
            null,
            'default'
        )
        engine.handleRealtimeEvent({ type: 'session-updated', sessionId: session.id })

        const oversized = 'y'.repeat(WORK_GRAPH_MAX_SUMMARY + 1)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: 'msg-wire-bound',
                seq: 1,
                localId: null,
                createdAt: Date.now(),
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: `Done.\n\nAGENT_NOTIFY_SUMMARY {"status":"done","summary":${JSON.stringify(oversized)}}`
                                }]
                            }
                        }
                    }
                }
            }
        })

        const rows = store.workGraph.listByRelatedSession('default', session.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]!.summary?.length).toBe(WORK_GRAPH_MAX_SUMMARY)
        expect(rows[0]!.summary?.length).toBeLessThan(oversized.length)
    })
})

describe('SyncEngine DSH native-id dedup triggers', () => {
    function confirmedMetadata(sessionId: string) {
        return {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh' as const,
            machineId: 'm1',
            dshSessionId: sessionId,
            dshConfirmedNativeId: { machineId: 'm1', sessionId }
        }
    }

    function makeEngine() {
        const store = new Store(':memory:')
        const engine = trackEngine(store, new SyncEngine(
            store,
            {} as never,
            new RpcRegistry(),
            { broadcast() {} } as never
        ))
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        const dedupCalls: string[] = []
        const originalDedup = cache.deduplicateByAgentSessionId.bind(cache)
        cache.deduplicateByAgentSessionId = async (sessionId: string) => {
            dedupCalls.push(sessionId)
            await originalDedup(sessionId)
        }
        return { engine, cache, dedupCalls }
    }

    function metadataPatch(cache: SessionCache, sessionId: string, metadata: Record<string, unknown>): SessionPatch {
        const current = cache.getSession(sessionId)!
        return {
            metadata: { version: current.metadataVersion + 1, value: metadata as never }
        }
    }

    async function settle(): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 0))
        await new Promise((resolve) => setTimeout(resolve, 0))
    }

    it('merges on a fresh publish but not on the bootstrap clear', async () => {
        const { engine, cache, dedupCalls } = makeEngine()
        const peer = cache.getOrCreateSession('dsh-trigger-peer', confirmedMetadata('d1'), null, 'default')
        const fresh = cache.getOrCreateSession('dsh-trigger-fresh', {
            path: '/tmp/project', host: 'localhost', flavor: 'dsh', machineId: 'm1'
        }, null, 'default')

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: fresh.id,
            data: metadataPatch(cache, fresh.id, confirmedMetadata('d1'))
        })
        await settle()

        expect(dedupCalls).toEqual([fresh.id])
        expect([peer.id, fresh.id].filter((id) => cache.getSession(id) != null)).toHaveLength(1)
    })

    it('does no work on the S3 clear and merges again on S6 re-confirm', async () => {
        const { engine, cache, dedupCalls } = makeEngine()
        const peer = cache.getOrCreateSession('dsh-reopen-peer', confirmedMetadata('d1'), null, 'default')
        const reopened = cache.getOrCreateSession('dsh-reopen-row', confirmedMetadata('d1'), null, 'default')
        const cleared = {
            path: '/tmp/project', host: 'localhost', flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1'
        }

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: reopened.id,
            data: metadataPatch(cache, reopened.id, cleared)
        })
        await settle()
        expect(dedupCalls).toEqual([reopened.id])
        expect(cache.getSession(peer.id)).toBeDefined()
        expect(cache.getSession(reopened.id)).toBeDefined()

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: reopened.id,
            data: metadataPatch(cache, reopened.id, confirmedMetadata('d1'))
        })
        await settle()
        expect(dedupCalls).toEqual([reopened.id, reopened.id])
        expect([peer.id, reopened.id].filter((id) => cache.getSession(id) != null)).toHaveLength(1)
    })

    it('dedups when a confirmation changes between colliding machine/session tuples', async () => {
        const { engine, cache, dedupCalls } = makeEngine()
        const first = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh' as const,
            machineId: 'runner:west',
            dshSessionId: 'thread',
            dshConfirmedNativeId: { machineId: 'runner:west', sessionId: 'thread' }
        }
        const second = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh' as const,
            machineId: 'runner',
            dshSessionId: 'west:thread',
            dshConfirmedNativeId: { machineId: 'runner', sessionId: 'west:thread' }
        }
        const peer = cache.getOrCreateSession('dsh-key-peer', second, null, 'default')
        const row = cache.getOrCreateSession('dsh-key-row', first, null, 'default')

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: row.id,
            data: metadataPatch(cache, row.id, second)
        })
        await settle()

        expect(dedupCalls).toEqual([row.id])
        expect([peer.id, row.id].filter((id) => cache.getSession(id) != null)).toHaveLength(1)
    })

    it('does not dedup unchanged older-CLI writes or unrelated patches', async () => {
        const { engine, cache, dedupCalls } = makeEngine()
        cache.getOrCreateSession('dsh-noop-peer', confirmedMetadata('d1'), null, 'default')
        const row = cache.getOrCreateSession('dsh-noop-row', {
            path: '/tmp/project', host: 'localhost', flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1'
        }, null, 'default')

        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: row.id,
            data: { todos: { version: 1, value: [] } } satisfies SessionPatch
        })
        engine.handleRealtimeEvent({
            type: 'session-updated',
            sessionId: row.id,
            data: {
                metadata: {
                    version: cache.getSession(row.id)!.metadataVersion + 1,
                    value: {
                        path: '/tmp/project', host: 'localhost', flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1'
                    }
                }
            } satisfies SessionPatch
        })

        expect(dedupCalls).toEqual([])
    })

    it('does not dedup DSH rows on alive, end or expiry events', async () => {
        const { engine, cache, dedupCalls } = makeEngine()
        const peer = cache.getOrCreateSession('dsh-lifecycle-peer', confirmedMetadata('d1'), null, 'default')
        const reopened = cache.getOrCreateSession('dsh-lifecycle-row', confirmedMetadata('d1'), null, 'default')

        engine.handleSessionAlive({ sid: reopened.id, time: 1_700_000_000_000 })
        engine.handleSessionEnd({ sid: reopened.id, time: 1_700_000_001_000 })
        cache.markSessionActive(reopened.id, 1)
        ;(engine as unknown as { expireInactive(): void }).expireInactive()
        await settle()

        expect(dedupCalls).toEqual([])
        expect(cache.getSession(peer.id)).toBeDefined()
        expect(cache.getSession(reopened.id)).toBeDefined()
    })
})
