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
        opts?: {
            startedBy?: 'runner' | 'terminal'
            startedFromRunner?: boolean
            flavor?: 'claude' | 'opencode' | 'codex'
            hostStartMarker?: string
        },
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
                ...(typeof opts?.hostStartMarker === 'string' && opts.hostStartMarker.length > 0
                    ? { hostStartMarker: opts.hostStartMarker }
                    : {}),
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

    function gateway(): Record<string, unknown> {
        return (engine as unknown as { rpcGateway: Record<string, unknown> }).rpcGateway
    }

    function seedGenerationLatches(
        sessionId: string,
        metadataPatch: Record<string, unknown>,
        owners: Array<{ hostPid: number; hostStartMarker: string }>,
    ): string[] {
        const before = cache().getSession(sessionId)!
        const map: Record<string, unknown> = {}
        const keys: string[] = []
        for (const owner of owners) {
            const key = `machine-x:${owner.hostPid}:${owner.hostStartMarker}`
            keys.push(key)
            map[key] = {
                machineId: 'machine-x',
                hostPid: owner.hostPid,
                hostStartMarker: owner.hostStartMarker,
                since: Date.now() - 1000,
                unresolvedTurn: true,
            }
        }
        expect(store.sessions.updateSessionMetadata(
            sessionId,
            { ...before.metadata!, ...metadataPatch, liveWorkByGeneration: map },
            before.metadataVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
        return keys
    }

    function seedRunnerRequests(sessionId: string, requests: Record<string, { hostPid: number; hostStartMarker: string }>): void {
        const before = cache().getSession(sessionId)!
        expect(store.sessions.updateSessionAgentState(
            sessionId,
            {
                requests: Object.fromEntries(Object.entries(requests).map(([id, owner]) => [id, {
                    tool: 'Bash',
                    arguments: {},
                    machineId: 'machine-x',
                    hostPid: owner.hostPid,
                    hostStartMarker: owner.hostStartMarker,
                    runnerOwned: true,
                }])),
            },
            before.agentStateVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
    }

    function exitsOf(sessionId: string): Record<string, { at: number; source: string }> | undefined {
        return cache().getSession(sessionId)?.metadata?.liveWorkGenerationExits
    }

    it('refuses Archive on a prior generation latch without an exit record — no probe consulted (#2697)', async () => {
        const sessionId = insertActiveSession('sess-gen-live', 'machine-x', 7001)
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        setKillSessionMissingTarget()
        let stopCalled = false
        let probes = 0
        gateway().stopRunnerSession = async () => {
            stopCalled = true
            return 'already_gone'
        }
        gateway().probeRunnerSessionExit = async () => {
            probes++
            return 'still_alive'
        }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(stopCalled).toBe(false)
        expect(probes).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]?.unresolvedTurn).toBe(true)
    })

    it('strands a prior latch whose runner died without an exit event even if a probe says already_gone (#2697)', async () => {
        // Documented strand: no exit record → archive-session-working. The
        // route out is #2660 / operator recovery, never a probe.
        const sessionId = insertActiveSession('sess-gen-strand', 'machine-x', 7001)
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        gateway().probeRunnerSessionExit = async () => 'already_gone'

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]?.unresolvedTurn).toBe(true)
        expect(exitsOf(sessionId)?.[priorKey!]).toBeUndefined()
    })


    it('strands on wrapper child-exit when the generation registered descendants (#2697)', async () => {
        const sessionId = insertActiveSession('sess-gen-child-exit-descendants', 'machine-x', 7001, { flavor: 'codex' })
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002, flavor: 'codex' }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        expect(engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]?.unresolvedTurn).toBe(true)
        expect(exitsOf(sessionId)?.[priorKey!]).toBeUndefined()
    })

    it('strands on wrapper child-exit when open tool descendants were latched (#2697)', async () => {
        const sessionId = insertActiveSession('sess-gen-child-exit-tools', 'machine-x', 7001)
        const priorKey = 'machine-x:7001:worker-A'
        const before = cache().getSession(sessionId)!
        expect(store.sessions.updateSessionMetadata(
            sessionId,
            {
                ...before.metadata!,
                hostStartMarker: 'worker-B',
                hostPid: 7002,
                liveWorkByGeneration: {
                    [priorKey]: {
                        machineId: 'machine-x',
                        hostPid: 7001,
                        hostStartMarker: 'worker-A',
                        since: Date.now() - 1000,
                        unresolvedTurn: true,
                        openToolCallIds: ['call-1'],
                        transcriptOpenWork: true,
                        descendantsRegistered: true,
                    },
                },
            },
            before.metadataVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
        expect(engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey]?.openToolCallIds).toEqual(['call-1'])
        expect(exitsOf(sessionId)?.[priorKey]).toBeUndefined()
    })

    it('clears a prior generation on its child-exit even when the replacement keeps the row, then archives (#2697)', async () => {
        const sessionId = insertActiveSession('sess-gen-child-exit', 'machine-x', 7001)
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])

        // Replacement B owns the row: deactivate is rejected, the latch is not.
        expect(engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })).toBe(false)
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]).toBeUndefined()
        expect(exitsOf(sessionId)?.[priorKey!]).toMatchObject({ source: 'child-exit' })

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('clears a prior generation on its stamped session-end without deactivating the replacement (#2697)', async () => {
        const sessionId = insertActiveSession('sess-gen-session-end', 'machine-x', 7001)
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: true })

        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
        })
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.hostStartMarker).toBe('worker-B')
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]).toBeUndefined()
        expect(exitsOf(sessionId)?.[priorKey!]).toMatchObject({ source: 'session-end' })
    })

    it('still refuses prior runner work after a terminal resume on the same row (#2658 / #2697)', async () => {
        const sessionId = insertActiveSession('sess-term-resume', 'machine-x', 7001, { startedBy: 'terminal' })
        seedGenerationLatches(sessionId, { startedBy: 'terminal', hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        setKillSessionMissingTarget()
        let probes = 0
        gateway().stopRunnerSession = async () => 'already_gone'
        gateway().probeRunnerSessionExit = async () => {
            probes++
            return 'already_gone'
        }

        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(probes).toBe(0)
    })

    it('clears only requests owned by the exited worker (#2658 / #2697)', async () => {
        const sessionId = insertActiveSession('sess-req-owner', 'machine-x', 7001)
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        seedRunnerRequests(sessionId, {
            'from-A': { hostPid: 7001, hostStartMarker: 'worker-A' },
            'from-B': { hostPid: 7002, hostStartMarker: 'worker-B' },
        })

        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
        })

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        gateway().probeRunnerSessionExit = async () => 'already_gone'
        const error = await engine.archiveSession(sessionId).catch(error => error)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        const requests = cache().getSession(sessionId)?.agentState?.requests
        expect(requests?.['from-A']).toBeUndefined()
        expect(requests?.['from-B']).toMatchObject({ hostStartMarker: 'worker-B', hostPid: 7002 })
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]).toBeUndefined()
    })

    it('keeps the exit record across a blocked Archive and ignores a late re-latch from the exited owner (#2697)', async () => {
        const sessionId = insertActiveSession('sess-retain-exit', 'machine-x', 7001)
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        seedRunnerRequests(sessionId, { 'from-B': { hostPid: 7002, hostStartMarker: 'worker-B' } })
        engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })
        // In-flight report from A lands after its exit on another socket.
        cache().setUnresolvedTurn(sessionId, true, {
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
            runnerOwned: true,
        })
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]).toBeUndefined()

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        const blocked = await engine.archiveSession(sessionId).catch(error => error)
        expect(blocked).toBeInstanceOf(ArchiveCleanupError)
        expect((blocked as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(exitsOf(sessionId)?.[priorKey!]).toMatchObject({ source: 'child-exit' })

        // B's ask resolves — retry archives.
        expect(store.sessions.updateSessionAgentState(
            sessionId,
            { requests: {} },
            cache().getSession(sessionId)!.agentStateVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('clears a runner-owned request without a latch only on its owner exit, not a probe (#2697)', async () => {
        const sessionId = insertActiveSession('sess-req-only', 'machine-x', 7001)
        seedRunnerRequests(sessionId, { lonely: { hostPid: 7001, hostStartMarker: 'worker-A' } })
        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        gateway().probeRunnerSessionExit = async () => 'already_gone'

        const blocked = await engine.archiveSession(sessionId).catch(error => error)
        expect(blocked).toBeInstanceOf(ArchiveCleanupError)
        expect((blocked as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(cache().getSession(sessionId)?.agentState?.requests?.lonely).toBeDefined()

        engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.agentState?.requests?.lonely).toBeUndefined()
    })

    it('does not re-latch transcript work for an exited owner (#2658 / #2697)', async () => {
        const { AGENT_MESSAGE_PAYLOAD_TYPE } = await import('@hapi/protocol')
        const sessionId = insertActiveSession('sess-exited-open-call', 'machine-x', 7001)
        const [ownerKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-A' }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        // Open call remains in the transcript after the worker exits.
        store.messages.upsertToolCallMessage(
            sessionId,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'call-orphan',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                    },
                },
                meta: {
                    sentFrom: 'cli',
                    reportingOwner: {
                        machineId: 'machine-x',
                        hostPid: 7001,
                        processStartMarker: 'worker-A',
                    },
                },
            },
            'call-orphan',
        )
        expect(engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })).toBe(true)
        // A late heartbeat + derived sweep must not resurrect the dead generation.
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: false })
        cache().noteDerivedWork(sessionId, true)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[ownerKey!]).toBeUndefined()

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[ownerKey!]).toBeUndefined()
    })

    it('blocks Archive on a terminal tool call before the derived sweep runs (#2658)', async () => {
        const { AGENT_MESSAGE_PAYLOAD_TYPE } = await import('@hapi/protocol')
        const sessionId = insertActiveSession('sess-term-open-call', 'machine-x', 8001, {
            startedBy: 'terminal',
        })
        // thinking=false, no derivedToolWork latch yet — the 5s sweep has not run.
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: false })
        expect(cache().getSession(sessionId)?.derivedToolWork ?? false).toBe(false)

        store.messages.upsertToolCallMessage(
            sessionId,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'call-live',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                    },
                },
            },
            'call-live',
        )

        setKillSessionMissingTarget()
        let killOrStop = 0
        const gateway = engine as unknown as {
            rpcGateway: {
                stopRunnerSession: unknown
                killSession: unknown
            }
        }
        gateway.rpcGateway.stopRunnerSession = async () => {
            killOrStop++
            return 'already_gone'
        }
        // killSession already set missing; count any stopRunnerSession only.

        const error = await engine.archiveSession(sessionId).catch((err) => err)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killOrStop).toBe(0)
        // Still no durable runner probe path for terminal — stop RPCs must not run.
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('archives an offline terminal with an unfinished transcript call (#2658)', async () => {
        const { AGENT_MESSAGE_PAYLOAD_TYPE } = await import('@hapi/protocol')
        const sessionId = insertActiveSession('sess-term-offline-orphan', 'machine-x', 8002, {
            startedBy: 'terminal',
        })
        store.messages.upsertToolCallMessage(
            sessionId,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'call-orphan-term',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                    },
                },
            },
            'call-orphan-term',
        )
        // Heartbeat expiry: terminal gone, no process observer left.
        cache().handleSessionEnd({ sid: sessionId, time: Date.now() })
        expect(cache().getSession(sessionId)?.active).toBe(false)

        setKillSessionMissingTarget()
        const gateway = engine as unknown as {
            rpcGateway: { stopRunnerSession: unknown }
        }
        gateway.rpcGateway.stopRunnerSession = async () => 'already_gone'

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('archives a Windows session with durable work after unplanned exit (#2660 scope)', async () => {
        // Platform scope: durable Archive refuse requires generation-bound exit
        // evidence. Windows lacks that without launch-time containment (#2660),
        // so outstanding durable work must not permanently 409 — fall through
        // to merge-base StopSession cleanup (exactly as good as today).
        engine.getOrCreateMachine(
            'machine-win',
            { host: 'win-host', platform: 'win32', happyCliVersion: 'test' },
            null,
            NAMESPACE,
        )
        const sessionId = insertActiveSession('sess-win-unplanned-exit', 'machine-win', 9001)
        const before = cache().getSession(sessionId)!
        const keyA = 'machine-win:9001:worker-A'
        expect(store.sessions.updateSessionMetadata(
            sessionId,
            {
                ...before.metadata!,
                hostStartMarker: 'worker-A',
                liveWorkByGeneration: {
                    [keyA]: {
                        machineId: 'machine-win',
                        hostPid: 9001,
                        hostStartMarker: 'worker-A',
                        since: Date.now() - 1000,
                        unresolvedTurn: true,
                        transcriptOpenWork: true,
                    },
                },
            },
            before.metadataVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)

        setKillSessionMissingTarget()
        let probes = 0
        const gateway = engine as unknown as {
            rpcGateway: {
                stopRunnerSession: unknown
                probeRunnerSessionExit: unknown
            }
        }
        // Probe would return unknown (no generation tombstone after unplanned
        // exit) — under the Windows scope we must not even require it.
        gateway.rpcGateway.probeRunnerSessionExit = async () => {
            probes++
            return 'unknown'
        }
        gateway.rpcGateway.stopRunnerSession = async () => 'already_gone'

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA]).toBeUndefined()
        // Durable Windows owners are skipped for ProbeSessionExit refuse.
        expect(probes).toBe(0)
    })

    function seedPendingPermission(tag: string, machineId: string, platform: string, hostPid: number): string {
        engine.getOrCreateMachine(
            machineId,
            { host: `${platform}-host`, platform, happyCliVersion: 'test' },
            null,
            NAMESPACE,
        )
        const sessionId = insertActiveSession(tag, machineId, hostPid)
        const before = cache().getSession(sessionId)!
        expect(store.sessions.updateSessionAgentState(
            sessionId,
            {
                requests: {
                    'perm': {
                        tool: 'Bash',
                        arguments: {},
                        machineId,
                        hostPid,
                        hostStartMarker: 'worker-A',
                        runnerOwned: true,
                    },
                },
            },
            before.agentStateVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
        setKillSessionMissingTarget()
        return sessionId
    }


    it('does not erase another machine\'s Windows pending ask after Stop on this machine (#2659)', async () => {
        engine.getOrCreateMachine(
            'machine-win-a',
            { host: 'win-a', platform: 'win32', happyCliVersion: 'test' },
            null,
            NAMESPACE,
        )
        engine.getOrCreateMachine(
            'machine-win-b',
            { host: 'win-b', platform: 'win32', happyCliVersion: 'test' },
            null,
            NAMESPACE,
        )
        const sessionId = insertActiveSession('sess-win-cross-machine', 'machine-win-b', 9100)
        const before = cache().getSession(sessionId)!
        expect(store.sessions.updateSessionAgentState(
            sessionId,
            {
                requests: {
                    'prior-a': {
                        tool: 'Bash',
                        arguments: {},
                        machineId: 'machine-win-a',
                        hostPid: 9001,
                        hostStartMarker: 'worker-A',
                        runnerOwned: true,
                    },
                    'current-b': {
                        tool: 'Bash',
                        arguments: {},
                        machineId: 'machine-win-b',
                        hostPid: 9100,
                        hostStartMarker: 'worker-B',
                        runnerOwned: true,
                    },
                },
            },
            before.agentStateVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.agentState?.requests?.['prior-a']).toBeDefined()
        expect(cache().getSession(sessionId)?.agentState?.requests?.['current-b']).toBeUndefined()
    })

    it('archives a Windows Runner with an unstamped pending ask after StopSession (merge-base parity)', async () => {
        engine.getOrCreateMachine(
            'machine-win-unstamped',
            { host: 'win-u', platform: 'win32', happyCliVersion: 'test' },
            null,
            NAMESPACE,
        )
        const sessionId = insertActiveSession('sess-win-unstamped', 'machine-win-unstamped', 9200)
        const before = cache().getSession(sessionId)!
        expect(store.sessions.updateSessionAgentState(
            sessionId,
            {
                requests: {
                    'unstamped': {
                        tool: 'Bash',
                        arguments: {},
                        runnerOwned: true,
                    },
                },
            },
            before.agentStateVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)
        setKillSessionMissingTarget()
        let requestAtStop: unknown
        gateway().stopRunnerSession = async () => {
            requestAtStop = cache().getSession(sessionId)?.agentState?.requests?.unstamped
            return 'already_gone'
        }

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(requestAtStop).toBeDefined()
        expect(cache().getSession(sessionId)?.agentState?.requests?.unstamped).toBeUndefined()
    })

    it('archives a Windows session with a stamped pending permission via StopSession (merge-base parity)', async () => {
        const sessionId = seedPendingPermission('sess-win-pending-perm', 'machine-win-req', 'win32', 9003)
        let probes = 0
        let requestAtStop: unknown
        const gateway = engine as unknown as {
            rpcGateway: { stopRunnerSession: unknown; probeRunnerSessionExit: unknown }
        }
        gateway.rpcGateway.probeRunnerSessionExit = async () => {
            probes++
            return 'unknown'
        }
        gateway.rpcGateway.stopRunnerSession = async () => {
            requestAtStop = cache().getSession(sessionId)?.agentState?.requests?.perm
            return 'already_gone'
        }

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(probes).toBe(0)
        // Not abandoned before StopSession confirmed exit.
        expect(requestAtStop).toBeDefined()
        expect(cache().getSession(sessionId)?.agentState?.requests?.perm).toBeUndefined()
    })

    it('keeps a Windows pending permission when StopSession cannot confirm exit', async () => {
        const sessionId = seedPendingPermission('sess-win-perm-unconfirmed', 'machine-win-req2', 'win32', 9004)
        const gateway = engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }
        gateway.rpcGateway.stopRunnerSession = async () => 'still_alive'

        const error = await engine.archiveSession(sessionId).catch((err) => err)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-cleanup-unconfirmed')
        expect(cache().getSession(sessionId)?.agentState?.requests?.perm).toBeDefined()
    })

    it('still refuses POSIX Archive while a live worker has a pending permission', async () => {
        const sessionId = seedPendingPermission('sess-linux-pending-perm', 'machine-linux-req', 'linux', 9005)
        let stopCalls = 0
        const gateway = engine as unknown as {
            rpcGateway: { stopRunnerSession: unknown; probeRunnerSessionExit: unknown }
        }
        gateway.rpcGateway.probeRunnerSessionExit = async () => 'still_alive'
        gateway.rpcGateway.stopRunnerSession = async () => {
            stopCalls++
            return 'already_gone'
        }

        const error = await engine.archiveSession(sessionId).catch((err) => err)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(stopCalls).toBe(0)
        expect(cache().getSession(sessionId)?.agentState?.requests?.perm).toBeDefined()
    })

    it('still refuses POSIX Archive when durable work has no verified exit', async () => {
        // Swing: Linux keeps the durable guard — unknown probe must 409.
        engine.getOrCreateMachine(
            'machine-linux',
            { host: 'linux-host', platform: 'linux', happyCliVersion: 'test' },
            null,
            NAMESPACE,
        )
        const sessionId = insertActiveSession('sess-posix-durable-unknown', 'machine-linux', 9002)
        const before = cache().getSession(sessionId)!
        const keyA = 'machine-linux:9002:worker-A'
        expect(store.sessions.updateSessionMetadata(
            sessionId,
            {
                ...before.metadata!,
                hostStartMarker: 'worker-A',
                liveWorkByGeneration: {
                    [keyA]: {
                        machineId: 'machine-linux',
                        hostPid: 9002,
                        hostStartMarker: 'worker-A',
                        since: Date.now() - 1000,
                        unresolvedTurn: true,
                    },
                },
            },
            before.metadataVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)

        setKillSessionMissingTarget()
        let stopCalls = 0
        const gateway = engine as unknown as {
            rpcGateway: {
                stopRunnerSession: unknown
                probeRunnerSessionExit: unknown
            }
        }
        gateway.rpcGateway.probeRunnerSessionExit = async () => 'unknown'
        gateway.rpcGateway.stopRunnerSession = async () => {
            stopCalls++
            return 'already_gone'
        }

        const error = await engine.archiveSession(sessionId).catch((err) => err)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(stopCalls).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA]?.unresolvedTurn)
            .toBe(true)
    })

    it('preserves live terminal active after a stamped prior-worker session-end (#2658)', async () => {
        const { AGENT_MESSAGE_PAYLOAD_TYPE } = await import('@hapi/protocol')
        // Late end from worker A must not clear terminal B before Archive's
        // transcript guard runs (shared endEventMatchesCurrentOwner).
        const sessionId = insertActiveSession('sess-prior-end-live-term', 'machine-x', 8001, {
            startedBy: 'terminal',
            hostStartMarker: 'terminal-B',
        })
        expect(cache().getSession(sessionId)?.metadata?.hostStartMarker).toBe('terminal-B')
        store.messages.upsertToolCallMessage(
            sessionId,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'call-term-after-end',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                    },
                },
            },
            'call-term-after-end',
        )
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: true })
        cache().noteDerivedWork(sessionId, true)
        expect(cache().getSession(sessionId)?.active).toBe(true)

        // Prior PID mismatch — gate must reject (would clear active without it).
        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
        })
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.derivedToolWork).toBe(true)

        // Same PID, wrong marker — exercises the marker branch of the shared gate.
        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 8001,
            processStartMarker: 'worker-A',
        })
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.hostStartMarker).toBe('terminal-B')

        setKillSessionMissingTarget()
        let killOrStop = 0
        const gateway = engine as unknown as {
            rpcGateway: {
                stopRunnerSession: unknown
                probeRunnerSessionExit: unknown
                killSession: unknown
            }
        }
        gateway.rpcGateway.stopRunnerSession = async () => {
            killOrStop++
            return 'already_gone'
        }
        gateway.rpcGateway.probeRunnerSessionExit = async () => 'already_gone'

        const error = await engine.archiveSession(sessionId).catch((err) => err)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        expect(killOrStop).toBe(0)
        expect(cache().getSession(sessionId)?.active).toBe(true)
    })

    it('preserves live terminal derivedToolWork when a prior runner exit verifies (#2658)', async () => {
        const { AGENT_MESSAGE_PAYLOAD_TYPE } = await import('@hapi/protocol')
        // Terminal replacement on a different PID; start marker omitted so
        // noteDerivedWork leaves the flag unattributed — the fail-open case.
        const sessionId = insertActiveSession('sess-prior-exit-live-term', 'machine-x', 8001, {
            startedBy: 'terminal',
        })
        const before = cache().getSession(sessionId)!
        const keyA = 'machine-x:7001:worker-A'
        expect(store.sessions.updateSessionMetadata(
            sessionId,
            {
                ...before.metadata!,
                liveWorkByGeneration: {
                    [keyA]: {
                        machineId: 'machine-x',
                        hostPid: 7001,
                        hostStartMarker: 'worker-A',
                        since: Date.now() - 1000,
                        unresolvedTurn: true,
                        transcriptOpenWork: true,
                    },
                },
            },
            before.metadataVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)

        store.messages.upsertToolCallMessage(
            sessionId,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: {
                        type: 'tool-call',
                        callId: 'call-term-live',
                        name: 'Bash',
                        input: {},
                        status: 'in_progress',
                    },
                },
            },
            'call-term-live',
        )
        // Unattributed derived latch (terminal omitted hostStartMarker).
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: false })
        cache().noteDerivedWork(sessionId, true)
        expect(cache().getSession(sessionId)?.derivedToolWork).toBe(true)

        setKillSessionMissingTarget()
        let killOrStop = 0
        const gateway = engine as unknown as {
            rpcGateway: {
                stopRunnerSession: unknown
                probeRunnerSessionExit: unknown
                killSession: unknown
            }
        }
        gateway.rpcGateway.stopRunnerSession = async () => {
            killOrStop++
            return 'already_gone'
        }
        gateway.rpcGateway.probeRunnerSessionExit = async () => 'already_gone'

        const error = await engine.archiveSession(sessionId).catch((err) => err)
        expect(error).toBeInstanceOf(ArchiveCleanupError)
        expect((error as ArchiveCleanupError).code).toBe('archive-session-working')
        // Prior exit must not wipe the terminal's unattributed derived flag.
        expect(cache().getSession(sessionId)?.derivedToolWork).toBe(true)
        expect(killOrStop).toBe(0)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).not.toBe('archived')
    })

    it('clears a dead current owner latch on child-exit when no descendants were registered, then archives (#2658 / #2697)', async () => {
        const sessionId = insertActiveSession('sess-exit-clears-plain', 'machine-x', 7001)
        const [keyA] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-A' }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])

        expect(engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })).toBe(true)
        expect(cache().getSession(sessionId)?.active).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA!]).toBeUndefined()
        expect(exitsOf(sessionId)?.[keyA!]).toMatchObject({ source: 'child-exit' })

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('deactivates current-owner child-exit with descendants without session-end bypass; stamped end then archives (#2658 / #2697)', async () => {
        const sessionId = insertActiveSession('sess-exit-clears-derived', 'machine-x', 7001)
        const [keyA] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-A' }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        // noteDerivedWork stamps transcriptOpenWork → descendantsRegistered.
        // Wrapper exit must not clear via stamped handleSessionEnd (#2697 remasure).
        cache().noteDerivedWork(sessionId, true)
        expect(cache().getSession(sessionId)?.derivedToolWork).toBe(true)

        expect(engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7001,
            processStartMarker: 'worker-A',
            time: Date.now(),
        })).toBe(true)
        expect(cache().getSession(sessionId)?.active).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA!]?.unresolvedTurn)
            .toBe(true)
        expect(exitsOf(sessionId)?.[keyA!]).toBeUndefined()

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        const refused = await engine.archiveSession(sessionId).catch(error => error)
        expect(refused).toBeInstanceOf(ArchiveCleanupError)
        expect((refused as ArchiveCleanupError).code).toBe('archive-session-working')

        // Authoritative session-end (not the child-exit bypass) clears the latch.
        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
        })
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA!]).toBeUndefined()
        expect(exitsOf(sessionId)?.[keyA!]).toMatchObject({ source: 'session-end' })

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })

    it('stamped omitGenerationExit deactivates without clearing durable latch (#2697 Codex unconfirmed shutdown)', async () => {
        // CLI keeps stamps + omitGenerationExit when app-server kill fails;
        // hub deactivates the matching owner but preserves the latch.
        const sessionId = insertActiveSession('sess-omit-gen-exit-latch', 'machine-x', 7001, {
            flavor: 'codex',
            hostStartMarker: 'worker-A',
        })
        const [keyA] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-A' }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        cache().noteDerivedWork(sessionId, true)

        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
            omitGenerationExit: true,
        })
        expect(cache().getSession(sessionId)?.active).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA!]?.unresolvedTurn)
            .toBe(true)
        expect(exitsOf(sessionId)?.[keyA!]).toBeUndefined()

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        const refused = await engine.archiveSession(sessionId).catch(error => error)
        expect(refused).toBeInstanceOf(ArchiveCleanupError)
        expect((refused as ArchiveCleanupError).code).toBe('archive-session-working')
    })

    it('stamped omitGenerationExit from a prior worker does not deactivate the replacement (#2697)', async () => {
        const sessionId = insertActiveSession('sess-omit-gen-exit-prior', 'machine-x', 7001, {
            hostStartMarker: 'worker-A',
        })
        const [priorKey] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
        ])
        engine.handleSessionAlive({ sid: sessionId, time: Date.now(), thinking: true })

        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
            omitGenerationExit: true,
        })
        expect(cache().getSession(sessionId)?.active).toBe(true)
        expect(cache().getSession(sessionId)?.thinking).toBe(true)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[priorKey!]?.unresolvedTurn)
            .toBe(true)
        expect(exitsOf(sessionId)?.[priorKey!]).toBeUndefined()
    })

    it('does not let a post-exit derived sweep re-block exited generations (#2672 / #2697)', async () => {
        const sessionId = insertActiveSession('sess-post-exit-sweep', 'machine-x', 7001)
        const [keyA, keyB] = seedGenerationLatches(sessionId, { hostStartMarker: 'worker-B', hostPid: 7002 }, [
            { hostPid: 7001, hostStartMarker: 'worker-A' },
            { hostPid: 7002, hostStartMarker: 'worker-B' },
        ])
        engine.handleSessionEnd({
            sid: sessionId,
            time: Date.now(),
            reason: 'error',
            machineId: 'machine-x',
            hostPid: 7001,
            processStartMarker: 'worker-A',
        })
        engine.handleSessionChildExited({
            machineId: 'machine-x',
            namespace: NAMESPACE,
            sid: sessionId,
            pid: 7002,
            processStartMarker: 'worker-B',
            time: Date.now(),
        })
        // Sweep restores the transient flag from leftover transcript.
        cache().noteDerivedWork(sessionId, true)

        setKillSessionMissingTarget()
        gateway().stopRunnerSession = async () => 'already_gone'
        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
        expect(cache().getSession(sessionId)?.derivedToolWork).toBe(false)
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyA!]).toBeUndefined()
        expect(cache().getSession(sessionId)?.metadata?.liveWorkByGeneration?.[keyB!]).toBeUndefined()
        expect(Object.keys(exitsOf(sessionId) ?? {}).sort()).toEqual([keyA!, keyB!].sort())
    })

    it('does not block explicit Archive on idleReconcileExempt alone', async () => {
        const sessionId = insertActiveSession('sess-exempt-archive', undefined, undefined, {
            startedBy: 'terminal',
        })
        const before = cache().getSession(sessionId)!
        expect(store.sessions.updateSessionMetadata(
            sessionId,
            { ...before.metadata!, idleReconcileExempt: true },
            before.metadataVersion,
            NAMESPACE,
        ).result).toBe('success')
        cache().refreshSession(sessionId)

        await engine.archiveSession(sessionId)
        expect(cache().getSession(sessionId)?.metadata?.lifecycleState).toBe('archived')
    })
})
