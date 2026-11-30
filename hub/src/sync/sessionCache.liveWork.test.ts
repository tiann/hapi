import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { liveWorkOwnerKey, MAX_LIVE_WORK_GENERATION_EXITS } from './liveWorkByGeneration'
import { SessionCache } from './sessionCache'

function createPublisher(events: SyncEvent[]): EventPublisher {
    return {
        emit: (event: SyncEvent) => {
            events.push(event)
        },
    } as unknown as EventPublisher
}

describe('SessionCache liveWorkByGeneration attribution (#2658)', () => {
    it('binds a late prior-worker heartbeat to that owner, not the current row', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-attr',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )

        // Late report from replaced worker A after B registered.
        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: true,
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
        })
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.unresolvedTurn).toBe(true)

        // B goes idle — must not erase A's latch.
        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            machineId: 'm1',
            hostPid: 200,
            processStartMarker: 'worker-B',
        })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.unresolvedTurn).toBe(true)
        store.close()
    })

    it('attributes a cross-machine late report to the reporting machine, not the current row', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-cross-machine',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'machine-B',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: true,
            machineId: 'machine-A',
            hostPid: 100,
            processStartMarker: 'worker-A',
        })
        const keyA = liveWorkOwnerKey({ machineId: 'machine-A', hostPid: 100, hostStartMarker: 'worker-A' })
        const entry = cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]
        expect(entry?.unresolvedTurn).toBe(true)
        expect(entry?.machineId).toBe('machine-A')
        store.close()
    })

    it('does not durable-latch terminal sessions (transient thinking only)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-terminal',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'terminal',
                machineId: 'm1',
                hostPid: 50,
            },
            null,
            'default',
        )

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: true,
            hostPid: 50,
            processStartMarker: 'term-marker',
        })
        expect(cache.getSession(session.id)?.thinking).toBe(true)
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration).toBeUndefined()
        store.close()
    })

    it('durable-latches attributed background snapshots under the reporting owner', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-bg',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )

        cache.setBackgroundTasks(
            session.id,
            [{ id: 'bg-1', type: 'local_bash', description: 'sleep' }],
            { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A' },
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.backgroundTasks).toHaveLength(1)

        // Empty snapshot from B must not erase A's durable bg latch.
        cache.setBackgroundTasks(
            session.id,
            [],
            { machineId: 'm1', hostPid: 200, processStartMarker: 'worker-B' },
        )
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.backgroundTasks).toHaveLength(1)
        store.close()
    })

    it('preserves a replacement\'s row-wide tasks across late prior-owner snapshots', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-bg-replace',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'terminal',
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )

        cache.setBackgroundTasks(
            session.id,
            [{ id: 'bg-b', type: 'local_bash', description: 'terminal-task' }],
            { machineId: 'm1', hostPid: 200, processStartMarker: 'worker-B', runnerOwned: false },
        )
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(1)

        cache.setBackgroundTasks(
            session.id,
            [],
            { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A', runnerOwned: true },
        )
        expect(cache.getSession(session.id)?.backgroundTasks?.some((t) => t.id === 'bg-b')).toBe(true)

        // Late nonempty from A must not wipe B.
        cache.setBackgroundTasks(
            session.id,
            [{ id: 'bg-a', type: 'local_bash', description: 'stale-a' }],
            { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A', runnerOwned: true },
        )
        const tasks = cache.getSession(session.id)?.backgroundTasks ?? []
        expect(tasks.some((t) => t.id === 'bg-b')).toBe(true)
        expect(tasks.some((t) => t.id === 'bg-a')).toBe(true)

        cache.clearTransientBackgroundForOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }),
        )
        expect(cache.getSession(session.id)?.backgroundTasks?.map((t) => t.id)).toEqual(['bg-b'])
        store.close()
    })


    it('expires a departed terminal\'s markerless background snapshot while a replacement stays online (#2659)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-bg-markerless-expire',
            { path: '/tmp/p', host: 'localhost', flavor: 'claude', startedBy: 'terminal', machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' },
            null,
            'default',
        )
        const realNow = Date.now
        let fakeNow = 1_700_000_000_000
        Date.now = () => fakeNow
        try {
            cache.setBackgroundTasks(session.id, [{ id: 'bg-t', type: 'local_bash', description: 'terminal-task' }])
            expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(1)
            // Replacement keeps the row active with attributed idle heartbeats.
            fakeNow += 301_000
            cache.handleSessionAlive({
                sid: session.id,
                time: fakeNow,
                thinking: false,
                machineId: 'm1',
                hostPid: 200,
                processStartMarker: 'worker-B',
                runnerOwned: false,
            })
            expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(0)
            expect(cache.getSession(session.id)?.backgroundTasks ?? []).toEqual([])
        } finally {
            Date.now = realNow
        }
        store.close()
    })

    it('keeps markerless terminal background work across a late empty attributed Runner snapshot (#2659)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-bg-markerless',
            { path: '/tmp/p', host: 'localhost', flavor: 'claude', startedBy: 'terminal', machineId: 'm1', hostPid: 200 },
            null,
            'default',
        )
        const runnerA = { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A', runnerOwned: true }
        cache.setBackgroundTasks(session.id, [{ id: 'bg-a', type: 'local_bash', description: 'runner-task' }], runnerA)
        cache.setBackgroundTasks(session.id, [{ id: 'bg-t', type: 'local_bash', description: 'terminal-task' }])
        expect(cache.getSession(session.id)?.backgroundTasks?.map((t) => t.id).sort()).toEqual(['bg-a', 'bg-t'])

        cache.setBackgroundTasks(session.id, [], runnerA)
        expect(cache.getSession(session.id)?.backgroundTasks?.map((t) => t.id)).toEqual(['bg-t'])
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(1)

        cache.clearTransientBackgroundForOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }),
        )
        expect(cache.getSession(session.id)?.backgroundTasks?.map((t) => t.id)).toEqual(['bg-t'])

        cache.setBackgroundTasks(session.id, [])
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(0)

        cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
        cache.setBackgroundTasks(session.id, [{ id: 'bg-t2', type: 'local_bash', description: 'terminal-task' }])
        cache.handleSessionEnd({ sid: session.id, time: Date.now() })
        cache.setBackgroundTasks(session.id, [], runnerA)
        expect(cache.getSession(session.id)?.backgroundTasks ?? []).toEqual([])
        store.close()
    })

    it('clears the row-wide background count when the sole attributed owner exits', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-bg-sole-exit',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        cache.setBackgroundTasks(
            session.id,
            [{ id: 'bg-a', type: 'local_bash', description: 'only-task' }],
            { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A', runnerOwned: true },
        )
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(1)

        cache.clearTransientBackgroundForOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }),
        )
        expect(cache.getSession(session.id)?.backgroundTaskCount).toBe(0)
        expect(cache.getSession(session.id)?.backgroundTasks ?? []).toEqual([])
        store.close()
    })

    it('keeps the queued-prompt guard across prior-gen thinking and exit', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-queued-think',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            machineId: 'm1',
            hostPid: 200,
            processStartMarker: 'worker-B',
        })
        cache.markMessageQueued(session.id)
        expect(cache.hasQueuedPromptWork(session.id)).toBe(true)

        // Late thinking from prior A must not cancel hub grace.
        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now() + 1,
            thinking: true,
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
        })
        expect(cache.hasQueuedPromptWork(session.id)).toBe(true)

        cache.clearTransientThinkingForOwner(session.id, keyA)
        expect(cache.getSession(session.id)?.thinking).toBe(true)
        expect(cache.hasQueuedPromptWork(session.id)).toBe(true)
        store.close()
    })

    it('preserves terminal thinking across a late prior-runner idle heartbeat', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-term-think',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'terminal',
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: true,
            machineId: 'm1',
            hostPid: 200,
            processStartMarker: 'worker-B',
            runnerOwned: false,
        })
        expect(cache.getSession(session.id)?.thinking).toBe(true)

        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now() + 1,
            thinking: false,
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        })
        expect(cache.getSession(session.id)?.thinking).toBe(true)
        store.close()
    })

    it('bounds transcript work on current-row replacement, not late prior reports', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-derived-bound',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )

        cache.noteRowGenerationOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }),
        )
        expect(cache.getTranscriptGenerationBoundarySeq(session.id)).toBeUndefined()

        store.messages.addMessage(session.id, { role: 'assistant', content: 'from-A' })
        const seqAtSwitch = store.messages.getMaxSeq(session.id)

        // Advance row metadata to B (replacement), then note B.
        const before = cache.getSession(session.id)!
        expect(store.sessions.updateSessionMetadata(
            session.id,
            {
                ...before.metadata!,
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            before.metadataVersion,
            'default',
        ).result).toBe('success')
        cache.refreshSession(session.id)

        cache.noteRowGenerationOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' }),
        )
        const boundary = cache.getTranscriptGenerationBoundarySeq(session.id)
        expect(boundary).toBe(seqAtSwitch)

        // Late A report must not move the cutoff.
        cache.noteRowGenerationOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }),
        )
        expect(cache.getTranscriptGenerationBoundarySeq(session.id)).toBe(boundary)
        store.close()
    })

    it('skips durable write/clear when the heartbeat omits owner identity', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-unmarked',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        const priorKey = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        const before = cache.getSession(session.id)!
        expect(store.sessions.updateSessionMetadata(
            session.id,
            {
                ...before.metadata!,
                liveWorkByGeneration: {
                    [priorKey]: {
                        machineId: 'm1',
                        hostPid: 100,
                        hostStartMarker: 'worker-A',
                        since: Date.now() - 1000,
                        unresolvedTurn: true,
                    },
                },
            },
            before.metadataVersion,
            'default',
        ).result).toBe('success')
        cache.refreshSession(session.id)

        // Unmarked idle heartbeat must not clear A's entry or invent a B latch.
        cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[priorKey]?.unresolvedTurn).toBe(true)
        store.close()
    })

    it('clears only permission requests for the verified full owner identity', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-requests',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            {
                requests: {
                    a: {
                        tool: 'Bash',
                        arguments: {},
                        machineId: 'm1',
                        hostPid: 100,
                        hostStartMarker: 'worker-A',
                    },
                    b: {
                        tool: 'Edit',
                        arguments: {},
                        machineId: 'm1',
                        hostPid: 200,
                        hostStartMarker: 'worker-B',
                    },
                    // Same marker as A but different PID — must not clear with A.
                    collide: {
                        tool: 'Read',
                        arguments: {},
                        machineId: 'm1',
                        hostPid: 999,
                        hostStartMarker: 'worker-A',
                    },
                    unmarked: { tool: 'Read', arguments: {} },
                },
            },
            'default',
        )

        cache.clearPendingAgentRequestsForOwner(session.id, {
            machineId: 'm1',
            hostPid: 100,
            hostStartMarker: 'worker-A',
        })
        const afterA = cache.getSession(session.id)?.agentState?.requests
        expect(afterA?.a).toBeUndefined()
        expect(afterA?.b).toBeDefined()
        expect(afterA?.collide).toBeDefined()
        expect(afterA?.unmarked).toBeDefined()
        store.close()
    })

    it('latches prior transcript tool work onto the previous owner before cutoff', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-transcript-latch',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        cache.noteRowGenerationOwner(session.id, keyA, true)
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: { type: 'tool-call', callId: 'tool_a', name: 'Bash' },
            },
        })
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        // Flip row identity to B in the cache, then note B so the cutoff
        // path latches A's open transcript work before advancing.
        const before = cache.getSession(session.id)!
        before.metadata = {
            ...before.metadata!,
            hostPid: 200,
            hostStartMarker: 'worker-B',
        }
        cache.noteRowGenerationOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' }),
        )
        expect(
            cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.transcriptOpenWork,
        ).toBe(true)
        // Idle thinking must not clear the transcript bit.
        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: false,
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        })
        expect(
            cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.transcriptOpenWork,
        ).toBe(true)
        store.close()
    })

    it('records transcript cutoff on metadata patch before the first keepalive', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-patch-cutoff',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        cache.noteRowGenerationOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }),
        )
        store.messages.addMessage(session.id, { role: 'assistant', content: 'from-A' })
        const seqAtSwitch = store.messages.getMaxSeq(session.id)
        const before = cache.getSession(session.id)!
        const nextMeta = {
            ...before.metadata!,
            hostPid: 200,
            hostStartMarker: 'worker-B',
        }
        expect(store.sessions.updateSessionMetadata(
            session.id,
            nextMeta,
            before.metadataVersion,
            'default',
        ).result).toBe('success')
        const stored = store.sessions.getSession(session.id)!
        expect(cache.applySessionPatch(session.id, {
            metadata: { version: stored.metadataVersion, value: stored.metadata },
        })).toBe(true)
        expect(cache.getTranscriptGenerationBoundarySeq(session.id)).toBe(seqAtSwitch)
        store.close()
    })

    it('keeps markerless thinking when an attributed worker reports', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-markerless-thinking',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'user',
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now(),
            thinking: true,
            // Markerless replacement — no host identity.
        })
        expect(cache.getSession(session.id)?.thinking).toBe(true)
        cache.handleSessionAlive({
            sid: session.id,
            time: Date.now() + 1,
            thinking: true,
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        })
        expect(cache.getSession(session.id)?.thinking).toBe(true)
        store.close()
    })

    it('expires stale terminal thinking without waiting for the replacement to idle', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-stale-thinking',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'user',
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        const realNow = Date.now
        let fakeNow = 1_700_000_000_000
        Date.now = () => fakeNow
        try {
            cache.handleSessionAlive({
                sid: session.id,
                time: fakeNow,
                thinking: true,
                machineId: 'm1',
                hostPid: 100,
                processStartMarker: 'worker-A',
                runnerOwned: false,
            })
            expect(cache.getSession(session.id)?.thinking).toBe(true)
            // B keeps the row online without clearing A (bootstrap-style idle omit).
            fakeNow += 301_000
            cache.handleSessionAlive({
                sid: session.id,
                time: fakeNow,
                thinking: false,
            })
            expect(cache.getSession(session.id)?.thinking).toBe(false)
        } finally {
            Date.now = realNow
        }
        store.close()
    })

    it('expires unattributed thinking on the same THINKING_STALE_MS clock (#2658)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-unattr-stale',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'terminal',
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        const realNow = Date.now
        let fakeNow = 1_700_000_000_000
        Date.now = () => fakeNow
        try {
            // Markerless thinking=true — no owner identity on the heartbeat.
            cache.handleSessionAlive({
                sid: session.id,
                time: fakeNow,
                thinking: true,
            })
            expect(cache.getSession(session.id)?.thinking).toBe(true)
            // Replacement keeps the row active with attributed idle; unattributed
            // must still expire (was unbounded retention before #2658).
            fakeNow += 301_000
            cache.handleSessionAlive({
                sid: session.id,
                time: fakeNow,
                thinking: false,
                machineId: 'm1',
                hostPid: 200,
                processStartMarker: 'worker-B',
                runnerOwned: false,
            })
            expect(cache.getSession(session.id)?.thinking).toBe(false)
        } finally {
            Date.now = realNow
        }
        store.close()
    })

    it('clears thinkingReportedAtByOwner and backgroundReportedAt on end and expire (#2658)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        type Maps = {
            thinkingReportedAtByOwner: Map<string, number>
            backgroundReportedAtByOwner: Map<string, number>
            unattributedThinkingAtBySessionId: Map<string, number>
        }
        const maps = cache as unknown as Maps
        const realNow = Date.now
        const base = 1_700_000_000_000
        Date.now = () => base
        try {
            const ended = cache.getOrCreateSession(
                'live-work-ts-end',
                {
                    path: '/tmp/p',
                    host: 'localhost',
                    flavor: 'claude',
                    startedBy: 'terminal',
                    machineId: 'm1',
                    hostPid: 100,
                    hostStartMarker: 'worker-A',
                },
                null,
                'default',
            )
            cache.handleSessionAlive({
                sid: ended.id,
                time: base,
                thinking: true,
                machineId: 'm1',
                hostPid: 100,
                processStartMarker: 'worker-A',
                runnerOwned: false,
            })
            cache.setBackgroundTasks(
                ended.id,
                [{ id: 'bg-1', type: 'local_bash', description: 'job' }],
                { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A' },
            )
            expect([...maps.thinkingReportedAtByOwner.keys()].some((k) => k.startsWith(ended.id + '\0')))
                .toBe(true)
            expect([...maps.backgroundReportedAtByOwner.keys()].some((k) => k.startsWith(ended.id + '\0')))
                .toBe(true)

            cache.handleSessionEnd({ sid: ended.id, time: base + 1_000 })
            expect([...maps.thinkingReportedAtByOwner.keys()].some((k) => k.startsWith(ended.id + '\0')))
                .toBe(false)
            expect([...maps.backgroundReportedAtByOwner.keys()].some((k) => k.startsWith(ended.id + '\0')))
                .toBe(false)
            expect(maps.unattributedThinkingAtBySessionId.has(ended.id)).toBe(false)

            const expired = cache.getOrCreateSession(
                'live-work-ts-expire',
                {
                    path: '/tmp/p',
                    host: 'localhost',
                    flavor: 'claude',
                    startedBy: 'terminal',
                    machineId: 'm1',
                    hostPid: 200,
                    hostStartMarker: 'worker-B',
                },
                null,
                'default',
            )
            cache.handleSessionAlive({
                sid: expired.id,
                time: base,
                thinking: true,
            })
            expect(maps.unattributedThinkingAtBySessionId.has(expired.id)).toBe(true)
            cache.handleSessionAlive({
                sid: expired.id,
                time: base,
                thinking: true,
                machineId: 'm1',
                hostPid: 200,
                processStartMarker: 'worker-B',
                runnerOwned: false,
            })
            expect([...maps.thinkingReportedAtByOwner.keys()].some((k) => k.startsWith(expired.id + '\0')))
                .toBe(true)

            // Thinking sessions use the 300s grace; past that the timestamp maps must drop.
            expect(cache.expireInactive(base + 300_001)).toEqual([expired.id])
            expect([...maps.thinkingReportedAtByOwner.keys()].some((k) => k.startsWith(expired.id + '\0')))
                .toBe(false)
            expect(maps.unattributedThinkingAtBySessionId.has(expired.id)).toBe(false)
        } finally {
            Date.now = realNow
        }
        store.close()
    })

    it('clears durable transcriptOpenWork for the settled owner only', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-settle-clear',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        const keyB = liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' })
        cache.noteReportedTranscriptToolWork(session.id, true, {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        })
        cache.noteReportedTranscriptToolWork(session.id, true, {
            machineId: 'm1',
            hostPid: 200,
            processStartMarker: 'worker-B',
            runnerOwned: true,
        })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.transcriptOpenWork).toBe(true)
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyB]?.transcriptOpenWork).toBe(true)
        // B settles — A must keep its latched bit.
        cache.clearTranscriptOpenWorkForOwner(session.id, keyB)
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.transcriptOpenWork).toBe(true)
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyB]?.transcriptOpenWork).toBeUndefined()
        store.close()
    })

    it('restores transcript cutoff across a hub-restart cache reload', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-restart-cutoff',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        cache.noteRowGenerationOwner(session.id, keyA, true)
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: { type: 'tool-call', callId: 'tool_a', name: 'Bash' },
            },
        })
        const before = cache.getSession(session.id)!
        before.metadata = {
            ...before.metadata!,
            hostPid: 200,
            hostStartMarker: 'worker-B',
        }
        cache.noteRowGenerationOwner(
            session.id,
            liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' }),
        )
        const cutoff = cache.getTranscriptGenerationBoundarySeq(session.id)
        expect(typeof cutoff).toBe('number')
        if (typeof cutoff !== 'number') throw new Error('expected cutoff')
        expect(
            cache.getSession(session.id)?.metadata?.transcriptGenerationBoundary,
        ).toEqual({
            ownerKey: liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' }),
            afterSeq: cutoff,
        })

        // Simulate hub restart: new cache over the same store.
        const reloaded = new SessionCache(store, createPublisher([]))
        reloaded.reloadAll()
        expect(reloaded.getTranscriptGenerationBoundarySeq(session.id)).toBe(cutoff)
        // A's open call stays below the restored cutoff — must not credit B.
        expect(store.messages.getLiveToolWork(session.id, cutoff)).toBe(false)
        store.close()
    })

    it('latches a late prior-worker tool report onto that owner, not the row', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-late-tool',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        const keyB = liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' })
        cache.noteReportedTranscriptToolWork(session.id, true, {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.transcriptOpenWork).toBe(true)
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyB]?.transcriptOpenWork).toBeUndefined()
        store.close()
    })

    it('retires matching openToolCallIds without clearing a concurrent call (#2673)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-call-ids',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        const reported = {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        }
        cache.noteReportedTranscriptToolWork(session.id, true, reported, {
            add: ['call-a', 'call-b'],
        })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.openToolCallIds)
            .toEqual(['call-a', 'call-b'])
        // call-b settles — call-a must stay latched.
        cache.noteReportedTranscriptToolWork(session.id, false, reported, {
            retire: ['call-b'],
        })
        const afterB = cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]
        expect(afterB?.transcriptOpenWork).toBe(true)
        expect(afterB?.openToolCallIds).toEqual(['call-a'])
        cache.noteReportedTranscriptToolWork(session.id, false, reported, {
            retire: ['call-a'],
        })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]).toBeUndefined()
        store.close()
    })

    it('Claude partial tool_result keeps the sibling openCallId latched (#2673)', () => {
        // Mirrors syncEngine derived sweep: open=true, add=survivors, retire=settled.
        // Without Claude ids in openCallIds, retire alone emptied the set and
        // cleared transcriptOpenWork while a sibling tool_use was still live.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = cache.getOrCreateSession(
            'live-work-claude-partial',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        const reported = {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        }
        cache.noteReportedTranscriptToolWork(session.id, true, reported, {
            add: ['tu-a', 'tu-b'],
        })
        cache.noteReportedTranscriptToolWork(session.id, true, reported, {
            add: ['tu-b'],
            retire: ['tu-a'],
        })
        const afterPartial = cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]
        expect(afterPartial?.transcriptOpenWork).toBe(true)
        expect(afterPartial?.openToolCallIds).toEqual(['tu-b'])
        cache.noteReportedTranscriptToolWork(session.id, false, reported, {
            retire: ['tu-b'],
        })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]).toBeUndefined()
        store.close()
    })

    it('clears derivedToolWork only for a matching verified owner (#2658 swing)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        // Attributed prior-runner latch — verified exit must clear it.
        const attributed = cache.getOrCreateSession(
            'derived-clear-attributed',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 100,
                hostStartMarker: 'worker-A',
            },
            null,
            'default',
        )
        const keyA = liveWorkOwnerKey({ machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' })
        cache.noteDerivedWork(attributed.id, true)
        expect(cache.getSession(attributed.id)?.derivedToolWork).toBe(true)
        cache.clearDerivedWorkForVerifiedOwners(attributed.id, new Set([keyA]))
        expect(cache.getSession(attributed.id)?.derivedToolWork).toBe(false)

        // Unattributed terminal latch (no start marker) — prior exit must NOT clear.
        const terminal = cache.getOrCreateSession(
            'derived-clear-unattributed',
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'terminal',
                machineId: 'm1',
                hostPid: 200,
            },
            null,
            'default',
        )
        cache.noteDerivedWork(terminal.id, true)
        expect(cache.getSession(terminal.id)?.derivedToolWork).toBe(true)
        cache.clearDerivedWorkForVerifiedOwners(terminal.id, new Set([keyA]))
        expect(cache.getSession(terminal.id)?.derivedToolWork).toBe(true)
        store.close()
    })
})

describe('SessionCache.recordAuthoritativeGenerationExit (#2697)', () => {
    function seed(cache: SessionCache) {
        const session = cache.getOrCreateSession(
            `exit-record-${Math.random()}`,
            {
                path: '/tmp/p',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'm1',
                hostPid: 200,
                hostStartMarker: 'worker-B',
            },
            null,
            'default',
        )
        for (const [hostPid, processStartMarker] of [[100, 'worker-A'], [200, 'worker-B']] as const) {
            cache.setUnresolvedTurn(session.id, true, { machineId: 'm1', hostPid, processStartMarker, runnerOwned: true })
        }
        return session
    }
    const ownerA = { machineId: 'm1', hostPid: 100, hostStartMarker: 'worker-A' }
    const keyA = liveWorkOwnerKey(ownerA)
    const keyB = liveWorkOwnerKey({ machineId: 'm1', hostPid: 200, hostStartMarker: 'worker-B' })

    it('persists the exit record and clears only that owner', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = seed(cache)
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]?.unresolvedTurn).toBe(true)

        cache.recordAuthoritativeGenerationExit(session.id, ownerA, 'child-exit')

        const meta = cache.getSession(session.id)?.metadata
        expect(meta?.liveWorkByGeneration?.[keyA]).toBeUndefined()
        expect(meta?.liveWorkByGeneration?.[keyB]?.unresolvedTurn).toBe(true)
        expect(meta?.liveWorkGenerationExits?.[keyA]).toMatchObject({ source: 'child-exit' })
        expect(cache.hasAuthoritativeGenerationExit(session.id, keyA)).toBe(true)
        expect(cache.hasAuthoritativeGenerationExit(session.id, keyB)).toBe(false)
        const stored = store.sessions.getSession(session.id)?.metadata as Record<string, unknown>
        expect((stored.liveWorkGenerationExits as Record<string, unknown>)[keyA]).toBeDefined()
        store.close()
    })

    it('survives a sparse CLI metadata replacement (hub-owned carry-forward)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = seed(cache)
        cache.recordAuthoritativeGenerationExit(session.id, ownerA, 'session-end')
        const current = store.sessions.getSession(session.id)!
        const sparse = { ...(current.metadata as Record<string, unknown>) }
        delete sparse.liveWorkGenerationExits
        expect(store.sessions.updateSessionMetadata(
            session.id, sparse, current.metadataVersion, 'default',
        ).result).toBe('success')
        const after = store.sessions.getSession(session.id)?.metadata as Record<string, unknown>
        expect((after.liveWorkGenerationExits as Record<string, unknown>)[keyA]).toMatchObject({ source: 'session-end' })
        store.close()
    })

    it('ignores later durable reports from the exited owner', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = seed(cache)
        cache.recordAuthoritativeGenerationExit(session.id, ownerA, 'child-exit')

        cache.setUnresolvedTurn(session.id, true, { machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A', runnerOwned: true })
        cache.noteReportedTranscriptToolWork(session.id, true, {
            machineId: 'm1', hostPid: 100, processStartMarker: 'worker-A', runnerOwned: true,
        }, { add: ['call-late'] })
        expect(cache.getSession(session.id)?.metadata?.liveWorkByGeneration?.[keyA]).toBeUndefined()
        store.close()
    })

    it('drops the exited owner pending requests and keeps others', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = seed(cache)
        const before = cache.getSession(session.id)!
        const request = (hostPid: number, hostStartMarker: string) => ({
            tool: 'Bash', arguments: {}, machineId: 'm1', hostPid, hostStartMarker, runnerOwned: true,
        })
        expect(store.sessions.updateSessionAgentState(session.id, {
            requests: { a: request(100, 'worker-A'), b: request(200, 'worker-B') },
        }, before.agentStateVersion, 'default').result).toBe('success')
        cache.refreshSession(session.id)

        cache.recordAuthoritativeGenerationExit(session.id, ownerA, 'session-end')
        const requests = cache.getSession(session.id)?.agentState?.requests
        expect(requests?.a).toBeUndefined()
        expect(requests?.b).toBeDefined()
        store.close()
    })

    it('is a no-op without full owner identity', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = seed(cache)
        cache.recordAuthoritativeGenerationExit(session.id, { ...ownerA, hostStartMarker: '' }, 'child-exit')
        cache.recordAuthoritativeGenerationExit(session.id, { ...ownerA, hostPid: 0 }, 'child-exit')
        cache.recordAuthoritativeGenerationExit(session.id, { ...ownerA, machineId: '' }, 'child-exit')
        const meta = cache.getSession(session.id)?.metadata
        expect(meta?.liveWorkGenerationExits).toBeUndefined()
        expect(meta?.liveWorkByGeneration?.[keyA]?.unresolvedTurn).toBe(true)
        store.close()
    })

    it('prunes the oldest records beyond the cap', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, createPublisher([]))
        const session = seed(cache)
        const realNow = Date.now
        try {
            for (let i = 0; i <= MAX_LIVE_WORK_GENERATION_EXITS; i++) {
                Date.now = () => 1_000_000 + i
                cache.recordAuthoritativeGenerationExit(session.id, { machineId: 'm1', hostPid: 1000 + i, hostStartMarker: `w-${i}` }, 'child-exit')
            }
        } finally {
            Date.now = realNow
        }
        const exits = cache.getSession(session.id)?.metadata?.liveWorkGenerationExits ?? {}
        expect(Object.keys(exits)).toHaveLength(MAX_LIVE_WORK_GENERATION_EXITS)
        expect(exits[liveWorkOwnerKey({ machineId: 'm1', hostPid: 1000, hostStartMarker: 'w-0' })]).toBeUndefined()
        store.close()
    })
})
