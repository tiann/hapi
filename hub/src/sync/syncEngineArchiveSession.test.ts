import { describe, expect, it, beforeEach } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { RpcTargetMissingError, RunnerStopRpcError } from './rpcGateway'
import { ArchiveCleanupError } from './archiveCleanupError'
import type { SessionCache } from './sessionCache'

/**
 * #1910 / #1705: `killSession` is a session-socket RPC. A missing target does
 * not prove the runner child is dead. Archive must always ask the runner via
 * `stopRunnerSession` when a machineId is known, and must refuse to archive
 * when the runner reports the process still alive (or unknown).
 */
describe('SyncEngine.archiveSession runner reaping (#1910)', () => {
    const preparationLease = { id: 'fixture', expiresAt: 123456 }
    let store: Store
    let engine: SyncEngine
    const NAMESPACE = 'default'

    function cache(): SessionCache {
        return (engine as unknown as { sessionCache: SessionCache }).sessionCache
    }

    function insertActiveSession(
        tag: string,
        machineId?: string,
        hostPid?: number,
        opts?: { startedBy?: 'runner' | 'terminal'; startedFromRunner?: boolean; flavor?: 'claude' | 'opencode' | 'codex' }
    ): string {
        const startedBy = opts?.startedBy ?? 'runner'
        const created = cache().getOrCreateSession(
            tag,
            {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: opts?.flavor ?? 'claude',
                startedBy,
                ...(opts?.startedFromRunner !== undefined
                    ? { startedFromRunner: opts.startedFromRunner }
                    : startedBy === 'runner' ? { startedFromRunner: true } : {}),
                ...(machineId ? { machineId } : {}),
                ...(typeof hostPid === 'number' ? { hostPid } : {}),
            },
            null,
            NAMESPACE
        )
        cache().markSessionActive(created.id)
        return created.id
    }

    function setKillSessionMissingTarget(): void {
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { throw new RpcTargetMissingError('KillSession', 'handler-not-registered') }
    }

    function setKillSessionOk(opts?: { pid?: number; processStartMarker?: string }): void {
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => ({
                ...(typeof opts?.pid === 'number' ? { pid: opts.pid } : {}),
                ...(opts?.processStartMarker ? { processStartMarker: opts.processStartMarker } : {}),
            })
    }

    beforeEach(() => {
        store = new Store(':memory:')
        engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    })

    it('keeps a hub archive deletable after a late thinking heartbeat, and accepts an explicit reopen', async () => {
        setKillSessionMissingTarget()
        for (const reopen of [false, true]) {
            const id = insertActiveSession(`late-alive-${reopen}`, undefined, undefined, { startedBy: 'terminal' })
            await engine.archiveSession(id)
            engine.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })
            expect(cache().getSession(id)?.active).toBe(false)
            expect(cache().getSession(id)?.thinking).toBe(false)
            if (reopen) {
                await cache().clearSessionArchiveMetadata(id)
                engine.handleSessionAlive({ sid: id, time: Date.now() })
                expect(cache().getSession(id)?.active).toBe(true)
            } else {
                await engine.deleteSession(id)
                expect(store.sessions.getSession(id)).toBeNull()
            }
        }
    })

    function setRewindPhase(id: string, phase: 'reserved' | 'prepared' | 'unknown' | 'rejected'): void {
        const current = store.sessions.getSession(id)!
        const operation = { operationId: 'archive-guard', nativeSessionId: 'native', workerId: 'worker',
            requestedLocalId: 'turn', nativeMessageId: 'native-turn', cutoffSeq: 1, sourceEpoch: 0,
            sourceMaxSeq: 1, reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase }
        expect(store.sessions.updateSessionMetadata(id, { ...current.metadata as object, opencodeRewind: operation },
            current.metadataVersion, NAMESPACE).result).toBe('success')
        cache().refreshSession(id)
    }

    it.each(['reserved', 'prepared', 'unknown'] as const)('blocks archive and process preparation before side effects during %s rewind', async phase => {
        const id = insertActiveSession(`archive-${phase}`, 'machine-x', 123, { flavor: 'opencode' })
        setRewindPhase(id, phase)
        let calls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession = async () => { calls++; return {} }
        await expect(engine.archiveSession(id)).rejects.toThrow('reconciliation')
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen', preparationLease, 'machine-x')).rejects.toThrow('reconciliation')
        expect(calls).toBe(0)
        expect(cache().getSession(id)?.active).toBe(true)
    })

    it('checks rewind before joining archive singleflight and releases failed cleanup for a safe retry', async () => {
        const id = insertActiveSession('archive-combined', 'machine-x', 123, { flavor: 'opencode' })
        store.messages.addMessage(id, { role: 'user', content: 'preserve' }, 'turn')
        let killCalls = 0, runnerCalls = 0
        let fail!: (error: Error) => void, entered!: () => void
        const runnerEntered = new Promise<void>(resolve => { entered = resolve })
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession = async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession = async () => {
            runnerCalls++
            if (runnerCalls > 1) return 'already_gone'
            return new Promise((_resolve, reject) => { fail = reject; entered() })
        }
        const outcomes = Promise.allSettled([engine.archiveSession(id), engine.archiveSession(id)])
        await runnerEntered
        expect(killCalls).toBe(1)
        expect(runnerCalls).toBe(1)
        setRewindPhase(id, 'unknown')
        await expect(engine.archiveSession(id)).rejects.toThrow('reconciliation')
        fail(new RunnerStopRpcError(true, new Error('ACK timed out')))
        for (const result of await outcomes) {
            expect(result.status).toBe('rejected')
            if (result.status === 'rejected') {
                expect(result.reason).toBeInstanceOf(ArchiveCleanupError)
                expect(result.reason.status).toBe(503)
                expect(result.reason.code).toBe('archive-cleanup-timeout')
            }
        }
        expect(cache().getSession(id)?.active).toBe(true)
        expect(store.messages.getAllMessages(id)).toHaveLength(1)
        expect(store.messages.getMessageEpoch(id)).toBe(0)
        setRewindPhase(id, 'rejected')
        await engine.archiveSession(id)
        expect(killCalls).toBe(2)
        expect(runnerCalls).toBe(2)
        expect(cache().getSession(id)?.metadata?.lifecycleState).toBe('archived')
        expect(store.messages.getAllMessages(id)).toHaveLength(1)
    })

    it('prepares a direct OpenCode stop by awaiting KillSession without recursing into StopSession', async () => {
        const id = insertActiveSession('opencode-stop', 'machine-x', 123, { flavor: 'opencode' })
        let release!: () => void
        let runnerCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession = (_id: string, options: unknown) => {
            expect(options).toEqual({ prepareOnly: true, expectedMachineId: 'machine-x', expectedPid: 123, expectedProcessStartMarker: 'gen-a', preparationLease })
            return new Promise((resolve) => { release = () => resolve({ pid: 123, machineId: 'machine-x', processStartMarker: 'gen-a', preparationLease }) })
        }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession = () => { runnerCalls++; throw new Error('recursive stop') }
        let ready = false
        const preparation = engine.prepareOpenCodeSessionStop(id, 123, 'gen-a', preparationLease, 'machine-x').then((status) => { ready = true; return status })
        await Promise.resolve()
        expect(ready).toBe(false)
        release()
        expect(await preparation).toBe('ready')
        expect(runnerCalls).toBe(0)
    })

    it('keeps direct OpenCode shutdown unconfirmed when its RPC is unreachable', async () => {
        const id = insertActiveSession('opencode-offline', 'machine-x', 123, { flavor: 'opencode' })
        setKillSessionMissingTarget()
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen-a', preparationLease, 'machine-x')).rejects.toBeInstanceOf(RpcTargetMissingError)
        expect(cache().getSession(id)?.active).toBe(true)
    })

    it('honors the archive-drained generation when the session socket dies before prepare-stop', async () => {
        const id = insertActiveSession('opencode-drained', 'machine-x', 123, { flavor: 'opencode' })
        const gateway = engine as unknown as { rpcGateway: { killSession: unknown; stopRunnerSession: unknown } }
        gateway.rpcGateway.killSession = async (_id: string, options?: { prepareOnly?: boolean }) => {
            if (options?.prepareOnly) throw new RpcTargetMissingError('KillSession', 'socket-disconnected')
            return { pid: 123, processStartMarker: 'gen-a' }
        }
        let enteredRunner!: () => void
        let releaseRunner!: () => void
        const runnerEntered = new Promise<void>(resolve => { enteredRunner = resolve })
        const holdRunner = new Promise<void>(resolve => { releaseRunner = resolve })
        gateway.rpcGateway.stopRunnerSession = async () => {
            // Park the archive mid-flight: KillSession drained, the CLI socket
            // is closing, the runner prepare-stop is about to arrive.
            enteredRunner()
            await holdRunner
            return 'already_gone'
        }
        const archive = engine.archiveSession(id)
        await runnerEntered
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen-a', preparationLease, 'machine-x')).resolves.toBe('ready')
        releaseRunner()
        await archive
        // The remembered generation is scoped to the archive in flight: after
        // cleanup, an unreachable socket is unconfirmed again.
        setKillSessionMissingTarget()
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen-a', preparationLease, 'machine-x')).rejects.toBeInstanceOf(RpcTargetMissingError)
    })

    it('does not honor a drained generation for a different wrapper generation', async () => {
        const id = insertActiveSession('opencode-drained-other', 'machine-x', 123, { flavor: 'opencode' })
        const gateway = engine as unknown as { rpcGateway: { killSession: unknown; stopRunnerSession: unknown } }
        gateway.rpcGateway.killSession = async (_id: string, options?: { prepareOnly?: boolean }) => {
            if (options?.prepareOnly) throw new RpcTargetMissingError('KillSession', 'socket-disconnected')
            return { pid: 123, processStartMarker: 'gen-a' }
        }
        let enteredRunner!: () => void
        let releaseRunner!: () => void
        const runnerEntered = new Promise<void>(resolve => { enteredRunner = resolve })
        const holdRunner = new Promise<void>(resolve => { releaseRunner = resolve })
        gateway.rpcGateway.stopRunnerSession = async () => {
            enteredRunner()
            await holdRunner
            return 'already_gone'
        }
        const archive = engine.archiveSession(id)
        await runnerEntered
        await expect(engine.prepareOpenCodeSessionStop(id, 999, 'gen-a', preparationLease, 'machine-x')).rejects.toBeInstanceOf(RpcTargetMissingError)
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen-other', preparationLease, 'machine-x')).rejects.toBeInstanceOf(RpcTargetMissingError)
        releaseRunner()
        await archive
    })

    it('skips other flavors but does not trust archived metadata as preparation for a live OpenCode process', async () => {
        setKillSessionMissingTarget()
        const claude = insertActiveSession('claude-stop', 'machine-x')
        expect(await engine.prepareOpenCodeSessionStop(claude, 123, 'gen-a', preparationLease, 'machine-x')).toBe('not_required')
        const archived = cache().getOrCreateSession('archived-opencode', {
            path: '/tmp/proj', host: 'localhost', flavor: 'opencode', lifecycleState: 'archived', machineId: 'machine-x'
        }, null, NAMESPACE)
        await expect(engine.prepareOpenCodeSessionStop(archived.id, 123, 'gen-a', preparationLease, 'machine-x')).rejects.toBeInstanceOf(RpcTargetMissingError)
    })

    it('rejects preparation acknowledged by a different wrapper generation', async () => {
        const id = insertActiveSession('opencode-other-generation', 'machine-x', 123, { flavor: 'opencode' })
        setKillSessionOk({ pid: 456, processStartMarker: 'gen-b' })
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen-a', preparationLease, 'machine-x')).rejects.toThrow('target generation')
    })

    it('rechecks the runner machine before addressing a process alias', async () => {
        const id = insertActiveSession('machine-transition', 'machine-new', 123, { flavor: 'opencode' })
        let called = false
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession = async () => { called = true; return {} }
        await expect(engine.prepareOpenCodeSessionStop(id, 123, 'gen-a', preparationLease, 'machine-old')).rejects.toThrow('machine')
        expect(called).toBe(false)
    })

    it('coalesces concurrent archive requests and releases the operation after completion', async () => {
        const sessionId = insertActiveSession('concurrent-archive', 'machine-x')
        setKillSessionOk()
        let release!: () => void
        const gate = new Promise<void>(resolve => { release = resolve })
        let calls = 0
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession = async () => {
            calls++
            await gate
            return 'already_gone'
        }
        const first = engine.archiveSession(sessionId)
        const second = engine.archiveSession(sessionId)
        await new Promise(resolve => setTimeout(resolve, 0))
        const concurrentCalls = calls
        release()
        await Promise.all([first, second])
        expect(concurrentCalls).toBe(1)
        await engine.archiveSession(sessionId)
        expect(calls).toBe(2)
    })

    it('reports lost runner confirmation without asserting the process is still running', async () => {
        const sessionId = insertActiveSession('runner-confirmation-lost', 'machine-x')
        setKillSessionOk()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession = async () => {
            throw new Error('connection lost')
        }
        await expect(engine.archiveSession(sessionId)).rejects.toThrow('Runner did not confirm session cleanup')
        expect(cache().getSession(sessionId)?.active).toBe(true)
    })

    it('preserves timeout uncertainty, then permits a real cleanup confirmation on retry', async () => {
        const sessionId = insertActiveSession('runner-confirmation-timeout', 'machine-x')
        setKillSessionOk()
        const gateway = (engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway
        gateway.stopRunnerSession = async () => { throw new RunnerStopRpcError(true, new Error('operation has timed out')) }
        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect(error.status).toBe(503)
        expect(error.code).toBe('archive-cleanup-timeout')
        expect(cache().getSession(sessionId)?.active).toBe(true)
        gateway.stopRunnerSession = async () => 'already_gone'
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('gives Runner cleanup an archive-specific budget exceeding the ordinary RPC timeout', async () => {
        const sessionId = insertActiveSession('runner-archive-budget', 'machine-x')
        setKillSessionOk()
        let timeoutMs = 0
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, _sid: string, opts: { timeoutMs: number }) => {
                timeoutMs = opts.timeoutMs
                return 'stopped'
            }
        await engine.archiveSession(sessionId)
        expect(timeoutMs).toBeGreaterThan(30_000)
        expect(timeoutMs).toBeLessThanOrEqual(90_000)
    })

    it('refuses archive before Kill when thinking (#2020)', async () => {
        const sessionId = insertActiveSession('sess-thinking-block', 'machine-x')
        cache().getSession(sessionId)!.thinking = true
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'already_gone'

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('refuses archive before Kill when derivedToolWork (#2020)', async () => {
        const sessionId = insertActiveSession('sess-derived-tools-block', 'machine-x')
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.derivedToolWork = true
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killCalls).toBe(0)
    })

    it('refuses archive before Kill when idleReconcileExempt (#2020)', async () => {
        const sessionId = insertActiveSession('sess-exempt-block', 'machine-x')
        const live = cache().getSession(sessionId)!
        live.thinking = false
        live.backgroundTaskCount = 0
        const current = cache().getSession(sessionId)!
        const metadata = { ...current.metadata!, idleReconcileExempt: true }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killCalls).toBe(0)
    })

    it('refuses archive before Kill when waiting on external work (#2020 / #2616)', async () => {
        const sessionId = insertActiveSession('sess-waiting-ci', 'machine-x')
        const live = cache().getSession(sessionId)!
        live.thinking = false
        live.backgroundTaskCount = 0
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            waiting: { since: Date.now(), reason: 'watch CI on tip' },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killCalls).toBe(0)
    })

    it('archives inactive waiting rows after a dead hostPid probe (#2020 crash recovery)', async () => {
        const sessionId = insertActiveSession('sess-inactive-stale-waiting', 'machine-x', 4242)
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            waiting: { since: Date.now() - 60_000, reason: 'stale after crash' },
            hostPid: 4242,
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.backgroundTaskCount = 0
        const stopIds: string[] = []
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                return 'already_gone'
            }

        await engine.archiveSession(sessionId)

        expect(stopIds[0]).toBe('PID-4242')
        expect(killCalls).toBe(1)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('refuses inactive quiet rows when the markerless hostPid probe is unknown (#2020)', async () => {
        // Runner returns unknown for a live PID probed without a start marker
        // (not still_alive) — heartbeat-expired workers look like this.
        const sessionId = insertActiveSession('sess-inactive-live-after-expiry', 'machine-x', 5252)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.backgroundTaskCount = 0
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'unknown'

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(killCalls).toBe(0)
    })

    it('refuses inactive waiting without hostPid instead of probing (#2020)', async () => {
        const sessionId = insertActiveSession('sess-inactive-waiting-no-pid', 'machine-x')
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            waiting: { since: Date.now() - 60_000, reason: 'CI' },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect((error as ArchiveCleanupError).message).toMatch(/metadata\.waiting/)
        expect(killCalls).toBe(0)
    })

    it('refuses quiet inactive rows when the hostPid probe throws (#2020)', async () => {
        const sessionId = insertActiveSession(
            'sess-inactive-probe-throw',
            'machine-x',
            8080,
        )
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.backgroundTaskCount = 0
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new RunnerStopRpcError(false, new Error('no runner')) }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unavailable')
        expect(killCalls).toBe(0)
    })

    it('archives finished Codex roots via STATUS evidence while siblings keep the wrapper (#2020)', async () => {
        const sessionId = insertActiveSession(
            'sess-inactive-codex-sibling',
            'machine-x',
            6060,
            { flavor: 'codex' },
        )
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.backgroundTaskCount = 0
        const stopIds: string[] = []
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                if (sid.startsWith('PID-')) return 'unknown'
                if (sid.startsWith('STATUS-')) return 'stopped'
                return 'already_gone'
            }

        await engine.archiveSession(sessionId)

        expect(stopIds[0]).toBe('PID-6060')
        expect(stopIds[1]).toBe(`STATUS-6060:${sessionId}`)
        expect(killCalls).toBe(1)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('refuses terminal with recorded hostPid unconditionally (#2740 split)', async () => {
        // Scope split: terminal+hostPid archive needs a system-wide archived-
        // metadata chokepoint (Hub + CLI writers). Until that lands, refuse
        // rather than archive against incomplete exit evidence.
        const sessionId = insertActiveSession(
            'sess-inactive-terminal-hostpid-quiet',
            'machine-x',
            8080,
            { startedBy: 'terminal' },
        )
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.backgroundTaskCount = 0
        let killCalls = 0
        let stopCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { stopCalls++; return 'already_gone' }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(killCalls).toBe(0)
        expect(stopCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('refuses active quiet terminal with recorded hostPid (#2740 split)', async () => {
        const sessionId = insertActiveSession(
            'sess-active-terminal-hostpid',
            'machine-x',
            8081,
            { startedBy: 'terminal' },
        )
        cache().getSession(sessionId)!.active = true
        cache().getSession(sessionId)!.thinking = false
        cache().getSession(sessionId)!.backgroundTaskCount = 0
        let killCalls = 0
        let stopCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { stopCalls++; return 'still_alive' }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(killCalls).toBe(0)
        expect(stopCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('lets quiet inactive terminal rows archive without hostPid when no Runner (#2020 / #1911)', async () => {
        const sessionId = insertActiveSession(
            'sess-inactive-terminal-no-pid',
            'machine-x',
            undefined,
            { startedBy: 'terminal' },
        )
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new RunnerStopRpcError(false, new Error('no runner')) }

        await engine.archiveSession(sessionId)

        expect(killCalls).toBe(1)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('refuses mid-turn terminal disconnect after heartbeat expiry without Runner (#2020)', async () => {
        // Expiry clears thinking/tools; expiredWhileWorking must still block
        // Runner-free KillSession until idle/end evidence or reconnect.
        const sessionId = insertActiveSession(
            'sess-expired-while-working-no-runner',
            'machine-x',
            undefined,
            { startedBy: 'terminal' },
        )
        const baseTime = Date.now()
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            cache().handleSessionAlive({ sid: sessionId, time: baseTime, thinking: true })
            const expired = cache().expireInactive(baseTime + 300_001)
            expect(expired).toEqual([sessionId])
            expect(cache().getSession(sessionId)?.metadata?.expiredWhileWorking).toBe(true)
            expect(cache().getSession(sessionId)?.thinking).toBe(false)

            let killCalls = 0
            ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
                async () => { killCalls++; return {} }
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
                async () => { throw new RunnerStopRpcError(false, new Error('no runner')) }

            const error = await engine.archiveSession(sessionId).catch(error => error)
            expect(error).toBeInstanceOf(ArchiveCleanupError)
            expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
            expect(killCalls).toBe(0)
            expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
        } finally {
            Date.now = originalDateNow
        }
    })

    it('refuses expiredWhileWorking terminal with hostPid even when PID is gone (#2740 split)', async () => {
        // Terminal+hostPid archive is out of #2020 scope until the archived-
        // metadata chokepoint lands — refuse even with affirmative PID exit.
        const sessionId = insertActiveSession(
            'sess-expired-while-working-dead-pid',
            'machine-x',
            7171,
            { startedBy: 'terminal' },
        )
        const current = cache().getSession(sessionId)!
        const update = store.sessions.updateSessionMetadata(
            sessionId,
            { ...current.metadata!, expiredWhileWorking: true, hostPid: 7171 },
            current.metadataVersion,
            NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let killCalls = 0
        let stopCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { stopCalls++; return 'already_gone' }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(killCalls).toBe(0)
        expect(stopCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('clears expiredWhileWorking when the session becomes active again (#2020)', async () => {
        const sessionId = insertActiveSession(
            'sess-expired-while-working-clear',
            undefined,
            undefined,
            { startedBy: 'terminal' },
        )
        const baseTime = Date.now()
        const originalDateNow = Date.now
        Date.now = () => baseTime
        try {
            cache().handleSessionAlive({ sid: sessionId, time: baseTime, thinking: true })
            expect(cache().expireInactive(baseTime + 300_001)).toEqual([sessionId])
            expect(cache().getSession(sessionId)?.metadata?.expiredWhileWorking).toBe(true)

            Date.now = () => baseTime + 301_000
            cache().handleSessionAlive({ sid: sessionId, time: baseTime + 301_000, thinking: false })
            expect(cache().getSession(sessionId)?.active).toBe(true)
            expect(cache().getSession(sessionId)?.metadata?.expiredWhileWorking).not.toBe(true)
        } finally {
            Date.now = originalDateNow
        }
    })

    it('archive never sends destructive ATTEMPT- stop during pending preflight (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-no-attempt-stop', 'machine-old', 4242)
        const attemptId = '44444444-4444-4444-8444-444444444444'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        const stopIds: string[] = []
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                return 'still_alive'
            }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect(stopIds).toEqual([`STATUS-ATTEMPT-${attemptId}`])
        expect(stopIds.some(id => id.startsWith('ATTEMPT-') && !id.startsWith('STATUS-ATTEMPT-'))).toBe(false)
    })

    it('refuses archive while a Codex resume attempt is still starting (#2020 / #2740)', async () => {
        // Attempt-scoped STATUS must outrank an older inactive binding: a
        // still_alive / unknown attempt refuses before KillSession/StopSession.
        const sessionId = insertActiveSession('sess-pending-resume-machine', 'machine-old', 4242)
        const attemptId = '11111111-1111-4111-8111-111111111111'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        const stopIds: string[] = []
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                // Inactive-binding-shaped reply must not authorize cleanup.
                if (sid === `STATUS-ATTEMPT-${attemptId}`) return 'still_alive'
                return 'stopped'
            }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(stopIds).toEqual([`STATUS-ATTEMPT-${attemptId}`])
        expect(killCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.codexResumePending?.attemptId)
            .toBe(attemptId)
    })

    it('archives after the pending resume attempt reports verified exit (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-resume-gone', 'machine-old', 4242)
        const attemptId = '22222222-2222-4222-8222-222222222222'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            startedBy: 'runner' as const,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        const stopIds: string[] = []
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => ({})
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                if (sid.startsWith('STATUS-ATTEMPT-')) return 'already_gone'
                return 'unknown'
            }

        await engine.archiveSession(sessionId)
        expect(stopIds[0]).toBe(`STATUS-ATTEMPT-${attemptId}`)
        expect(stopIds.every(id => id.startsWith('STATUS-ATTEMPT-') || id.startsWith('PID-'))).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.codexResumePending).toBeUndefined()
    })

    it('refuses pending resume with protected work before any Runner RPC (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-resume-working', 'machine-old', 4242)
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            expiredWhileWorking: true,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId: '33333333-3333-4333-8333-333333333333',
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let stopCalls = 0
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { stopCalls++; return 'stopped' }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(stopCalls).toBe(0)
        expect(killCalls).toBe(0)
    })

    it('refuses legacy pending resume without attemptId (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-resume-legacy', 'machine-old', 4242)
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            codexResumePending: { machineId: 'machine-pending', nativeSessionId: 'native-1' },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let stopCalls = 0
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { stopCalls++; return 'already_gone' }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(stopCalls).toBe(0)
    })

    it('refuses pending resume when STATUS-ATTEMPT reports still_alive (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-still-alive', 'machine-old', 4242)
        const attemptId = '55555555-5555-4555-8555-555555555555'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let killCalls = 0
        const stopIds: string[] = []
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                return 'still_alive'
            }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(stopIds).toEqual([`STATUS-ATTEMPT-${attemptId}`])
        expect(killCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.codexResumePending).toBeDefined()
    })

    it('refuses quiet ACTIVE pending resume before KillSession (#2740 round 16)', async () => {
        // STATUS-ATTEMPT must run regardless of active — quiet active pending
        // used to skip the inactive-only preflight and hit KillSession first.
        const sessionId = insertActiveSession('sess-pending-active-still-alive', 'machine-old', 4242)
        const attemptId = '99999999-9999-4999-8999-999999999999'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            startedBy: 'runner' as const,
            startedFromRunner: true,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        expect(cache().getSession(sessionId)?.active).toBe(true)
        cache().getSession(sessionId)!.thinking = false
        let killCalls = 0
        const stopIds: string[] = []
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                return 'still_alive'
            }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(stopIds).toEqual([`STATUS-ATTEMPT-${attemptId}`])
        expect(killCalls).toBe(0)
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.codexResumePending?.attemptId)
            .toBe(attemptId)
    })

    it('refuses pending resume when STATUS-ATTEMPT returns unknown (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-unknown', 'machine-old', 4242)
        const attemptId = '77777777-7777-4777-8777-777777777777'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let killCalls = 0
        const stopIds: string[] = []
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopIds.push(sid)
                return 'unknown'
            }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(stopIds).toEqual([`STATUS-ATTEMPT-${attemptId}`])
        expect(killCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.codexResumePending).toBeDefined()
    })

    it('refuses pending resume when STATUS-ATTEMPT RPC is unreachable (#2740)', async () => {
        const sessionId = insertActiveSession('sess-pending-unreachable', 'machine-old', 4242)
        const attemptId = '88888888-8888-4888-8888-888888888888'
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            machineId: 'machine-old',
            hostPid: 4242,
            codexResumePending: {
                machineId: 'machine-pending',
                nativeSessionId: 'native-1',
                attemptId,
            },
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        cache().getSession(sessionId)!.thinking = false
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new Error('runner offline') }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unavailable')
        expect(killCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.codexResumePending).toBeDefined()
    })

    it('refuses archived shared roots when hostPid probe is unknown (#2020)', async () => {
        const sessionId = insertActiveSession('sess-archived-shared-unknown-pid', 'machine-x', 9090)
        const current = cache().getSession(sessionId)!
        const metadata = {
            ...current.metadata!,
            waiting: { since: Date.now() - 60_000, reason: 'stale' },
            hostPid: 9090,
            lifecycleState: 'archived' as const,
        }
        const update = store.sessions.updateSessionMetadata(
            sessionId, metadata, current.metadataVersion, NAMESPACE,
        )
        if (update.result !== 'success') throw new Error('metadata update failed')
        cache().refreshSession(sessionId)
        cache().getSession(sessionId)!.active = false
        let killCalls = 0
        ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession =
            async () => { killCalls++; return {} }
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'unknown'

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killCalls).toBe(0)
    })

    it('does not archive when the runner confirms still_alive after KillSession miss', async () => {
        const sessionId = insertActiveSession('sess-still-alive', 'machine-x')
        setKillSessionMissingTarget()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'still_alive'

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('always calls stopRunnerSession after a successful KillSession', async () => {
        const sessionId = insertActiveSession('sess-kill-ok', 'machine-x')
        setKillSessionOk()
        let calledWith: [string, string] | undefined
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (machineId: string, sid: string) => {
                calledWith = [machineId, sid]
                return 'already_gone'
            }

        await engine.archiveSession(sessionId)

        expect(calledWith).toEqual(['machine-x', sessionId])
        expect(cache().getSession(sessionId)?.active).toBe(false)
        // Stop confirmed before CLI could flush — hub must author archive metadata.
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.archivedBy).toBe('hub')
    })

    it('archives once the runner confirms the process is gone', async () => {
        const sessionId = insertActiveSession('sess-confirmed-gone', 'machine-x')
        setKillSessionMissingTarget()
        let calledWith: [string, string] | undefined
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (machineId: string, sid: string) => {
                calledWith = [machineId, sid]
                return 'already_gone'
            }

        await engine.archiveSession(sessionId)

        expect(calledWith).toEqual(['machine-x', sessionId])
        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(false)
        expect(session?.metadata?.lifecycleState).toBe('archived')
    })

    it('falls back to archiving when the session has no known machine', async () => {
        const sessionId = insertActiveSession('sess-no-machine')
        setKillSessionMissingTarget()
        let stopRunnerSessionCalled = false
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { stopRunnerSessionCalled = true; return 'already_gone' }

        await engine.archiveSession(sessionId)

        expect(stopRunnerSessionCalled).toBe(false)
        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(false)
        expect(session?.metadata?.lifecycleState).toBe('archived')
    })

    it('emits Socket.IO update-session when hub-authoring archive without a machine (#1910)', async () => {
        const emitted: Array<{ room: string; event: string; payload: unknown }> = []
        const io = {
            of: (ns: string) => ({
                to: (room: string) => ({
                    emit: (event: string, payload: unknown) => {
                        if (ns === '/cli') {
                            emitted.push({ room, event, payload })
                        }
                    }
                })
            })
        }
        engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        const sessionId = insertActiveSession('sess-hub-archive-socket')
        setKillSessionMissingTarget()

        await engine.archiveSession(sessionId)

        expect(emitted).toHaveLength(1)
        expect(emitted[0]?.room).toBe(`session:${sessionId}`)
        expect(emitted[0]?.event).toBe('update')
        const body = (emitted[0]?.payload as { body: { t: string; metadata: { version: number; value: { archivedBy?: string; lifecycleState?: string } } } }).body
        expect(body.t).toBe('update-session')
        expect(body.metadata.value.lifecycleState).toBe('archived')
        expect(body.metadata.value.archivedBy).toBe('hub')
        expect(body.metadata.version).toBeGreaterThan(0)
    })

    it('does NOT archive when both KillSession and machine StopSession targets are missing', async () => {
        // #1911 bot Major: both RPC targets missing is not proof the detached
        // CLI exited (KillMode=process orphans survive). Keep the row
        // unconfirmed until StopSession can run after the runner reconnects.
        const sessionId = insertActiveSession('sess-machine-unreachable', 'machine-x')
        setKillSessionMissingTarget()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new RpcTargetMissingError('StopSession', 'handler-not-registered') }

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('does NOT archive when machine StopSession is missing but KillSession was reachable', async () => {
        // Machine socket alone missing is not proof the detached child is gone
        // (KillMode=process). KillSession succeeded → refuse without confirm.
        const sessionId = insertActiveSession('sess-machine-only-missing', 'machine-x')
        setKillSessionOk()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new RpcTargetMissingError('StopSession', 'handler-not-registered') }

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('does NOT archive when the runner reports unknown after KillSession miss', async () => {
        const sessionId = insertActiveSession('sess-unknown-to-runner', 'machine-x')
        setKillSessionMissingTarget()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'unknown'

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('does NOT archive when KillSession succeeded but StopSession stays unknown without a confirmable pid', async () => {
        // KillSession ack alone is not exit proof; without a pid the runner
        // cannot confirm termination of an untracked CLI (#1910).
        const sessionId = insertActiveSession('sess-kill-ok-unknown-no-pid', 'machine-x')
        setKillSessionOk()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'unknown'

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('does NOT archive when KillSession pid confirm lacks a start marker (PID reuse guard)', async () => {
        const sessionId = insertActiveSession('sess-kill-ok-pid-no-marker', 'machine-x')
        setKillSessionOk({ pid: 4242 })
        const stopCalls: Array<{ sid: string; marker?: string }> = []
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string, opts?: { processStartMarker?: string }) => {
                stopCalls.push({ sid, marker: opts?.processStartMarker })
                return 'unknown'
            }

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        // Without a marker, do not attempt the raw-PID confirm kill.
        expect(stopCalls).toEqual([{ sid: sessionId, marker: undefined }])
        expect(cache().getSession(sessionId)?.active).toBe(true)
    })

    it('does NOT archive when KillSession pid confirm still reports unknown (socket drop is not exit)', async () => {
        const sessionId = insertActiveSession('sess-kill-ok-pid-unknown', 'machine-x')
        setKillSessionOk({ pid: 4242, processStartMarker: 'started-at-1' })
        const stopCalls: Array<{ sid: string; marker?: string }> = []
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string, opts?: { processStartMarker?: string }) => {
                stopCalls.push({ sid, marker: opts?.processStartMarker })
                return 'unknown'
            }

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        expect(stopCalls).toEqual([
            { sid: sessionId, marker: undefined },
            { sid: 'PID-4242', marker: 'started-at-1' },
        ])
        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('archives when KillSession pid confirm returns already_gone after session-id unknown', async () => {
        const sessionId = insertActiveSession('sess-kill-ok-pid-gone', 'machine-x')
        setKillSessionOk({ pid: 4242, processStartMarker: 'started-at-1' })
        const stopCalls: Array<{ sid: string; marker?: string }> = []
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string, opts?: { processStartMarker?: string }) => {
                stopCalls.push({ sid, marker: opts?.processStartMarker })
                return sid.startsWith('PID-') ? 'already_gone' : 'unknown'
            }

        await engine.archiveSession(sessionId)

        expect(stopCalls).toEqual([
            { sid: sessionId, marker: undefined },
            { sid: 'PID-4242', marker: 'started-at-1' },
        ])
        expect(cache().getSession(sessionId)?.active).toBe(false)
    })

    it('archives via metadata.hostPid tombstone when KillSession supplies no confirmable pid (#1911 dogfood)', async () => {
        // Peer #1820 estate gap: StopSession(hapiId)=unknown, process already dead,
        // KillSession missed — hub must check metadata.hostPid before 409.
        const sessionId = insertActiveSession('sess-hostpid-tombstone', 'machine-x', 3704400)
        setKillSessionMissingTarget()
        const stopCalls: Array<{ sid: string; marker?: string }> = []
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string, opts?: { processStartMarker?: string }) => {
                stopCalls.push({ sid, marker: opts?.processStartMarker })
                return sid === 'PID-3704400' ? 'already_gone' : 'unknown'
            }

        await engine.archiveSession(sessionId)

        expect(stopCalls).toEqual([
            { sid: sessionId, marker: undefined },
            { sid: 'PID-3704400', marker: undefined },
        ])
        expect(cache().getSession(sessionId)?.active).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('does NOT archive when metadata.hostPid confirm reports still_alive', async () => {
        const sessionId = insertActiveSession('sess-hostpid-alive', 'machine-x', 3704400)
        setKillSessionMissingTarget()
        const stopCalls: string[] = []
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async (_machineId: string, sid: string) => {
                stopCalls.push(sid)
                return sid === 'PID-3704400' ? 'still_alive' : 'unknown'
            }

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        expect(stopCalls).toEqual([sessionId, 'PID-3704400'])
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('does NOT archive when StopSession fails ambiguously', async () => {
        const sessionId = insertActiveSession('sess-machine-ambiguous-failure', 'machine-x')
        setKillSessionMissingTarget()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new Error('ack timeout') }

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()

        const session = cache().getSession(sessionId)
        expect(session?.active).toBe(true)
        expect(session?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('archives a terminal session when no runner is connected', async () => {
        const sessionId = insertActiveSession('sess-terminal-no-runner', 'machine-x', undefined, {
            startedBy: 'terminal',
        })
        setKillSessionOk()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => { throw new Error('machine offline') }

        await engine.archiveSession(sessionId)

        expect(cache().getSession(sessionId)?.active).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('archives a never-started machine-spawn stub when StopSession returns unknown (no hostPid)', async () => {
        // #1911 Opus Major: keep-stub after ambiguous spawn has startedBy=runner,
        // no hostPid → StopSession unknown forever while runner online.
        const stubId = crypto.randomUUID()
        const created = cache().getOrCreateSession(
            `machine-spawn:${stubId}`,
            {
                path: '/tmp/proj',
                host: 'localhost',
                flavor: 'claude',
                startedBy: 'runner',
                startedFromRunner: true,
                machineId: 'machine-x',
            },
            null,
            NAMESPACE,
            undefined,
            undefined,
            undefined,
            stubId
        )
        cache().markSessionActive(created.id)
        expect(created.id).toBe(stubId)
        expect(store.sessions.getSession(stubId)?.tag).toBe(`machine-spawn:${stubId}`)

        setKillSessionMissingTarget()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'unknown'

        await engine.archiveSession(stubId)

        expect(cache().getSession(stubId)?.active).toBe(false)
        expect(cache().getSession(stubId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('does NOT archive a non-stub runner session on unknown without hostPid', async () => {
        const sessionId = insertActiveSession('sess-live-unknown-no-pid', 'machine-x')
        setKillSessionMissingTarget()
        ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
            async () => 'unknown'

        await expect(engine.archiveSession(sessionId)).rejects.toThrow()
        expect(cache().getSession(sessionId)?.active).toBe(true)
    })
})
