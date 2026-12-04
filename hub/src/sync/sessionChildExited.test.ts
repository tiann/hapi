import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { SyncEvent } from '@hapi/protocol/types'
import { SyncEngine } from './syncEngine'

const NAMESPACE = 'default'
const MACHINE = 'machine-1'
const PID = 4242
const START_MARKER = 'Mon Jan  1 00:00:00 2024'

function collectEvents(): { events: SyncEvent[]; sink: { broadcast(event: SyncEvent): void } } {
    const events: SyncEvent[] = []
    return {
        events,
        sink: { broadcast(event: SyncEvent) { events.push(event) } }
    }
}

function createEngine(rooms?: Map<string, Set<string>>): {
    store: Store
    engine: SyncEngine
    events: SyncEvent[]
} {
    const store = new Store(':memory:')
    const { events, sink } = collectEvents()
    const io = rooms
        ? {
            of: (_name: string) => ({
                adapter: { rooms },
                to: () => ({ emit: () => {} })
            })
        }
        : {}
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), sink as never)
    return { store, engine, events }
}

function registerMachine(engine: SyncEngine): void {
    engine.getOrCreateMachine(
        MACHINE,
        { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
        null,
        NAMESPACE
    )
    engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
}

function createOwnedSession(
    engine: SyncEngine,
    tag: string,
    overrides: Record<string, unknown> = {}
) {
    return engine.getOrCreateSession(
        tag,
        {
            path: '/tmp/project',
            host: 'localhost',
            machineId: MACHINE,
            hostPid: PID,
            hostStartMarker: START_MARKER,
            startedBy: 'runner',
            lifecycleState: 'running',
            flavor: 'claude',
            claudeSessionId: 'claude-session-1',
            ...overrides
        },
        null,
        NAMESPACE,
        'sonnet'
    )
}

function markActive(engine: SyncEngine, sessionId: string, thinking = true): void {
    engine.handleSessionAlive({
        sid: sessionId,
        time: Date.now(),
        thinking,
        mode: 'remote'
    })
}

describe('handleSessionChildExited owner guard', () => {
    it('marks the current owner inactive instead of waiting for the keep-alive grace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-current-owner')
            markActive(engine, session.id)

            expect(engine.getSession(session.id)?.active).toBe(true)
            expect(engine.getSession(session.id)?.thinking).toBe(true)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(true)
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(false)
            expect(after?.thinking).toBe(false)
            // "inactive, not archived": the row stays resumable.
            expect(after?.metadata?.lifecycleState).toBe('running')
            expect(after?.metadata?.archivedBy).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('deactivates Codex current-owner child-exit without writing a session-end exit that would bypass the clear gate (#2697)', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-codex-no-bypass', {
                flavor: 'codex',
                codexSessionId: 'codex-native-1',
            })
            markActive(engine, session.id)
            const cache = (engine as unknown as { sessionCache: {
                setUnresolvedTurn(id: string, on: boolean, reported: Record<string, unknown>): void
            } }).sessionCache
            cache.setUnresolvedTurn(session.id, true, {
                machineId: MACHINE, hostPid: PID, processStartMarker: START_MARKER, runnerOwned: true,
            })
            const ownerKey = `${MACHINE}:${PID}:${START_MARKER}`
            expect(engine.getSession(session.id)?.metadata?.liveWorkByGeneration?.[ownerKey]?.unresolvedTurn)
                .toBe(true)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now(),
            })

            expect(handled).toBe(true)
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(false)
            expect(after?.thinking).toBe(false)
            // Latch survives — wrapper exit ≠ generation completion for Codex.
            expect(after?.metadata?.liveWorkByGeneration?.[ownerKey]?.unresolvedTurn).toBe(true)
            // No stamped handleSessionEnd bypass: no exit record of any source.
            expect(after?.metadata?.liveWorkGenerationExits?.[ownerKey]).toBeUndefined()
            expect(after?.metadata?.liveWorkGenerationExits).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('clears only the exited generation pending requests on an owner-matched child exit', () => {
        const { store, engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-clears-requests')
            markActive(engine, session.id)
            const before = engine.getSession(session.id)!
            const request = (hostPid: number, hostStartMarker: string) => ({
                tool: 'Bash', arguments: {}, machineId: MACHINE, hostPid, hostStartMarker, runnerOwned: true,
            })
            expect(store.sessions.updateSessionAgentState(session.id, {
                requests: { exited: request(PID, START_MARKER), other: request(PID + 1, 'other-generation') },
            }, before.agentStateVersion, NAMESPACE).result).toBe('success')
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(session.id)

            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(true)
            const requests = engine.getSession(session.id)?.agentState?.requests
            expect(requests?.exited).toBeUndefined()
            expect(requests?.other).toBeDefined()
        } finally {
            engine.stop()
        }
    })

    it('ignores a late notice about an older pid after the session was resumed elsewhere', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-pid')
            markActive(engine, session.id)

            // Resume elsewhere: same row, new process generation in metadata.
            engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'terminated' })
            const resumedPid = PID + 1
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: resumedPid,
                hostStartMarker: 'Tue Jan  2 00:00:00 2024'
            }
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a stamped session-end from a prior worker while the replacement stays active (#2658)', () => {
        // Shared endEventMatchesCurrentOwner gate: session-end and
        // session-child-exited must both refuse a late prior stamp.
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'session-end-prior-stamp')
            markActive(engine, session.id, true)
            engine.handleSessionAlive({
                sid: session.id,
                time: Date.now(),
                thinking: true,
                mode: 'remote',
            })
            // Replacement terminal on a new PID (row still active).
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: PID + 50,
                hostStartMarker: 'terminal-B',
                startedBy: 'terminal',
            }
            engine.handleSessionAlive({
                sid: session.id,
                time: Date.now(),
                thinking: true,
                mode: 'remote',
            })
            expect(engine.getSession(session.id)?.active).toBe(true)
            expect(engine.getSession(session.id)?.thinking).toBe(true)

            engine.handleSessionEnd({
                sid: session.id,
                time: Date.now(),
                reason: 'error',
                machineId: MACHINE,
                hostPid: PID,
                processStartMarker: START_MARKER,
            })

            const after = engine.getSession(session.id)
            expect(after?.active).toBe(true)
            expect(after?.thinking).toBe(true)
            expect(after?.metadata?.hostPid).toBe(PID + 50)
        } finally {
            engine.stop()
        }
    })

    it('ignores a reused pid whose process generation differs', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-marker')
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a no-marker notice older than the current owner registration when the session has no start marker', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            // sessionFactory leaves hostStartMarker undefined when the
            // start-marker probe fails, so the guard must fall back to time.
            const firstRegistrationAt = Date.now() - 5_000
            const session = createOwnedSession(engine, 'child-exit-no-marker-stale', {
                hostStartMarker: undefined,
                lifecycleStateSince: firstRegistrationAt
            })
            markActive(engine, session.id)

            // The pid was reused: a new owner generation re-registered the same
            // pid (still without a marker) after the old process had exited.
            const reregisteredAt = Date.now() - 1_000
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: PID,
                hostStartMarker: undefined,
                lifecycleStateSince: reregisteredAt
            }

            const staleHandled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: firstRegistrationAt + 1_000
            })
            expect(staleHandled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)

            // A notice at or after the current owner's registration is about
            // the live owner and must still deactivate immediately.
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: Date.now()
            })
            expect(handled).toBe(true)
            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.getSession(session.id)?.thinking).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('ignores a notice carrying a marker when the session registered none', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-notice-marker-only', {
                hostStartMarker: undefined
            })
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores notices from a different machine or namespace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-cross-machine')
            markActive(engine, session.id)

            expect(engine.handleSessionChildExited({
                machineId: 'machine-2',
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: 'other',
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('records an authoritative exit and clears a prior generation latch even when deactivate is rejected (#2697)', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-prior-latch')
            markActive(engine, session.id)
            const cache = (engine as unknown as { sessionCache: {
                setUnresolvedTurn(id: string, on: boolean, reported: Record<string, unknown>): void
            } }).sessionCache
            cache.setUnresolvedTurn(session.id, true, {
                machineId: MACHINE, hostPid: PID, processStartMarker: START_MARKER, runnerOwned: true,
            })
            const priorKey = `${MACHINE}:${PID}:${START_MARKER}`
            expect(engine.getSession(session.id)?.metadata?.liveWorkByGeneration?.[priorKey]?.unresolvedTurn).toBe(true)

            // Replacement generation now owns the row.
            const current = engine.getSession(session.id)!
            current.metadata = { ...current.metadata!, hostPid: PID + 1, hostStartMarker: 'replacement' }

            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now(),
            })).toBe(false)
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(true)
            expect(after?.metadata?.liveWorkByGeneration?.[priorKey]).toBeUndefined()
            expect(after?.metadata?.liveWorkGenerationExits?.[priorKey]).toMatchObject({ source: 'child-exit' })
        } finally {
            engine.stop()
        }
    })

    it('does not record an exit for a markerless child-exit (#2697)', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-markerless', { hostStartMarker: undefined })
            markActive(engine, session.id)
            engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: Date.now(),
            })
            expect(engine.getSession(session.id)?.metadata?.liveWorkGenerationExits).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('records a stamped prior-worker session-end exit without touching the replacement (#2697)', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'session-end-prior-exit-record')
            markActive(engine, session.id, true)
            const current = engine.getSession(session.id)!
            current.metadata = { ...current.metadata!, hostPid: PID + 50, hostStartMarker: 'worker-B' }

            engine.handleSessionEnd({
                sid: session.id,
                time: Date.now(),
                reason: 'error',
                machineId: MACHINE,
                hostPid: PID,
                processStartMarker: START_MARKER,
            })
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(true)
            expect(after?.thinking).toBe(true)
            expect(after?.metadata?.liveWorkGenerationExits?.[`${MACHINE}:${PID}:${START_MARKER}`])
                .toMatchObject({ source: 'session-end' })
            expect(after?.metadata?.liveWorkGenerationExits?.[`${MACHINE}:${PID + 50}:worker-B`]).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('is a no-op for an already inactive session', () => {
        const { engine, events } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-already-inactive')

            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(events.filter((event) => event.type === 'session-ended')).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })
})
