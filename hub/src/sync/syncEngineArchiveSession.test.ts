import { describe, expect, it, beforeEach, afterEach } from 'bun:test'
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
        opts?: { startedBy?: 'runner' | 'terminal'; startedFromRunner?: boolean; flavor?: 'claude' | 'opencode' }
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

    afterEach(() => {
        // stop() before close: SyncEngine's 5s inactivity tick otherwise
        // outlives the store and throws "Cannot use a closed database"
        // between tests (tiann/hapi#2970).
        engine.stop()
        store.close()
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
        // Replace the beforeEach engine with an io-wired one; stop the prior
        // tick first so it cannot fire against this store after close (#2970).
        engine.stop()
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

    describe('parent-child cascading archive', () => {
        function insertChildSession(
            tag: string,
            groupLeaderId: string,
            opts?: {
                machineId?: string
                active?: boolean
                lifecycleState?: 'running' | 'idle' | 'archived'
                namespace?: string
                startedBy?: 'runner' | 'terminal'
                flavor?: 'claude' | 'opencode'
            }
        ): string {
            const startedBy = opts?.startedBy ?? 'runner'
            const created = cache().getOrCreateSession(
                tag,
                {
                    path: '/tmp/proj',
                    host: 'localhost',
                    flavor: opts?.flavor ?? 'claude',
                    startedBy,
                    ...(startedBy === 'runner' ? { startedFromRunner: true } : {}),
                    ...(opts?.machineId ? { machineId: opts.machineId } : {}),
                    ...(opts?.lifecycleState ? { lifecycleState: opts.lifecycleState } : {}),
                    groupLeaderId,
                },
                null,
                opts?.namespace ?? NAMESPACE
            )
            if (opts?.active !== false) {
                cache().markSessionActive(created.id)
            }
            return created.id
        }

        it('archives live child sessions before archiving the parent and skips already-archived or foreign-namespace children', async () => {
            const parentId = insertActiveSession('parent-cascade', 'machine-x')
            const activeChildId = insertChildSession('child-active', parentId, { machineId: 'machine-x', active: true })
            const staleIdleChildId = insertChildSession('child-idle', parentId, {
                machineId: 'machine-x',
                active: false,
                lifecycleState: 'idle',
            })
            const alreadyArchivedChildId = insertChildSession('child-archived', parentId, {
                machineId: 'machine-x',
                active: false,
                lifecycleState: 'archived',
            })
            const foreignNsChildId = insertChildSession('child-other-ns', parentId, {
                machineId: 'machine-x',
                active: true,
                namespace: 'other-namespace',
            })
            const unrelatedId = insertActiveSession('unrelated-session', 'machine-x')

            const stopOrder: string[] = []
            setKillSessionOk()
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
                async (_machineId: string, sid: string) => {
                    stopOrder.push(sid)
                    return 'stopped'
                }

            const result = await engine.archiveSession(parentId, { cascadeChildren: true })

            expect(result.archivedChildIds.sort()).toEqual([activeChildId, staleIdleChildId].sort())
            expect(stopOrder.at(-1)).toBe(parentId)
            expect(stopOrder.slice(0, 2).sort()).toEqual([activeChildId, staleIdleChildId].sort())
            expect(stopOrder).not.toContain(alreadyArchivedChildId)
            expect(stopOrder).not.toContain(foreignNsChildId)
            expect(stopOrder).not.toContain(unrelatedId)

            expect(cache().getSession(parentId)?.active).toBe(false)
            expect(cache().getSession(parentId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(activeChildId)?.active).toBe(false)
            expect(cache().getSession(activeChildId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(staleIdleChildId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(foreignNsChildId)?.active).toBe(true)
            expect(cache().getSession(unrelatedId)?.active).toBe(true)
        })

        it('archives preallocated starting child stubs along with the parent', async () => {
            const parentId = insertActiveSession('parent-with-stub', 'machine-x')
            const stubId = crypto.randomUUID()
            cache().getOrCreateSession(
                `machine-spawn:${stubId}`,
                {
                    path: '/tmp/proj',
                    host: 'localhost',
                    flavor: 'claude',
                    startedBy: 'runner',
                    startedFromRunner: true,
                    machineId: 'machine-x',
                    groupLeaderId: parentId,
                },
                null,
                NAMESPACE,
                undefined,
                undefined,
                undefined,
                stubId
            )

            const stopped: string[] = []
            setKillSessionMissingTarget()
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
                async (_machineId: string, sid: string) => {
                    stopped.push(sid)
                    return sid === stubId ? 'unknown' : 'already_gone'
                }

            const result = await engine.archiveSession(parentId, { cascadeChildren: true })

            expect(result.archivedChildIds).toEqual([stubId])
            expect(stopped).toEqual([stubId, parentId])
            expect(cache().getSession(stubId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(parentId)?.metadata?.lifecycleState).toBe('archived')
        })

        it('keeps the parent active if a child fails cleanup, then succeeds on retry', async () => {
            const parentId = insertActiveSession('parent-retry', 'machine-x')
            const childOkId = insertChildSession('child-ok', parentId, { machineId: 'machine-x' })
            const childFailId = insertChildSession('child-fail', parentId, { machineId: 'machine-x' })

            let allowFailChild = false
            const stopped: string[] = []
            setKillSessionOk()
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
                async (_machineId: string, sid: string) => {
                    stopped.push(sid)
                    if (sid === childFailId && !allowFailChild) {
                        return 'still_alive'
                    }
                    return 'stopped'
                }

            const firstError = await engine.archiveSession(parentId, { cascadeChildren: true }).catch((err) => err)
            expect(firstError).toBeInstanceOf(ArchiveCleanupError)
            expect(firstError.status).toBe(409)
            expect(cache().getSession(childOkId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(childFailId)?.active).toBe(true)
            expect(cache().getSession(parentId)?.active).toBe(true)
            expect(stopped).not.toContain(parentId)

            allowFailChild = true
            const retryResult = await engine.archiveSession(parentId, { cascadeChildren: true })
            expect(retryResult.archivedChildIds).toEqual([childFailId])
            expect(cache().getSession(childFailId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(parentId)?.metadata?.lifecycleState).toBe('archived')
        })

        it('aborts before touching children when the parent has a pending OpenCode rewind', async () => {
            const parentId = insertActiveSession('parent-rewind', 'machine-x', 123, { flavor: 'opencode' })
            const childId = insertChildSession('child-untouched', parentId, { machineId: 'machine-x' })
            setRewindPhase(parentId, 'prepared')

            const calls: string[] = []
            ;(engine as unknown as { rpcGateway: { killSession: unknown } }).rpcGateway.killSession = async (sid: string) => {
                calls.push(sid)
                return {}
            }

            await expect(engine.archiveSession(parentId, { cascadeChildren: true })).rejects.toThrow('reconciliation')
            expect(calls).toEqual([])
            expect(cache().getSession(childId)?.active).toBe(true)
            expect(cache().getSession(parentId)?.active).toBe(true)
        })

        it('archives a child spawned during the parent shutdown window', async () => {
            const parentId = insertActiveSession('parent-late-child', 'machine-x')
            let lateChildId = ''
            setKillSessionOk()
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
                async (_machineId: string, sid: string) => {
                    if (sid === parentId && !lateChildId) {
                        lateChildId = insertChildSession('child-late', parentId, { machineId: 'machine-x' })
                    }
                    return 'stopped'
                }

            const result = await engine.archiveSession(parentId, { cascadeChildren: true })
            expect(lateChildId).not.toBe('')
            expect(result.archivedChildIds).toEqual([lateChildId])
            expect(cache().getSession(parentId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(lateChildId)?.metadata?.lifecycleState).toBe('archived')
        })

        it('does not archive children by default when cascadeChildren is omitted', async () => {
            const parentId = insertActiveSession('parent-no-cascade', 'machine-x')
            const childId = insertChildSession('child-kept', parentId, { machineId: 'machine-x' })
            setKillSessionOk()
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession =
                async () => 'stopped'

            const result = await engine.archiveSession(parentId)
            expect(result.archivedChildIds).toEqual([])
            expect(cache().getSession(parentId)?.metadata?.lifecycleState).toBe('archived')
            expect(cache().getSession(childId)?.active).toBe(true)
        })
    })
})
