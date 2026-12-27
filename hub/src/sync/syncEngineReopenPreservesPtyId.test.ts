import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { Session } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { RpcGateway } from './rpcGateway'
import { SyncEngine } from './syncEngine'

/**
 * Reopening an archived PTY session must reuse the SAME hub session id.
 *
 * Before the fix `resumeSession` always went through `spawn-in-directory`,
 * which mints a brand-new hub session id; the old row was then deleted by
 * `mergeSessions(oldId, newId, { deleteOldSession: true })`. That made the
 * stable id 404 and surfaced a second (new-id) row in the list.
 *
 * The fix threads the existing hub session id into the spawn RPC for the PTY
 * resume path (via the CLI `existingSessionId` bootstrap), so the runner
 * reuses the row instead of minting a new one — no new id, no merge, no delete.
 *
 * These tests inject a fake `rpcGateway.spawnSession` that faithfully models
 * the runner contract: when an existing hub session id is handed to it the
 * runner reuses that id (same row); otherwise it mints a new hub session id
 * (a fresh row), reproducing the legacy behavior.
 */
describe('SyncEngine reopen/resume PTY session id preservation', () => {
    let store: Store
    let engine: SyncEngine
    let mintedNewId: string | undefined

    const NAMESPACE = 'default'

    /** Minimal MachineCache stand-in; must include expireInactive (SyncEngine's 5s timer). */
    function fakeMachineCache() {
        return {
            getOnlineMachinesByNamespace: () => [
                { id: 'machine-x', metadata: { host: 'localhost' } }
            ],
            expireInactive: () => {}
        }
    }

    function baseMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            path: '/tmp/proj',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'agy',
            agySessionId: 'agy-conv-1',
            ...overrides
        }
    }

    /** existingSessionId precedes startingMode in rpcGateway.spawnSession. */
    function readExistingSessionId(args: unknown[]): string | undefined {
        const value = args[12]
        return typeof value === 'string' && value.length > 0 ? value : undefined
    }

    let capturedExistingSessionId: string | undefined
    let staleReadyPresentAtSpawn = false

    function installFakeRunner(): void {
        const cache = (engine as unknown as { sessionCache: import('./sessionCache').SessionCache }).sessionCache
        ;(engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
        ;(engine as unknown as { waitForSessionReady: unknown }).waitForSessionReady = async () => 'ready'
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async (...args: unknown[]) => {
                const existingSessionId = readExistingSessionId(args)
                capturedExistingSessionId = existingSessionId
                staleReadyPresentAtSpawn = existingSessionId
                    ? (engine as unknown as { sessionReadyIds: Set<string> }).sessionReadyIds.has(existingSessionId)
                    : false
                if (existingSessionId) {
                    // Runner honored the existing hub id — reuse the row.
                    return { type: 'success', sessionId: existingSessionId }
                }
                // Legacy: runner mints a brand-new hub session id (new row).
                const created = cache.getOrCreateSession(
                    'runner-minted-new-tag',
                    baseMetadata(),
                    { startingMode: 'pty' },
                    NAMESPACE
                )
                mintedNewId = created.id
                return { type: 'success', sessionId: created.id }
            }
    }

    function insertSession(
        sessionId: string,
        metadata: Record<string, unknown>,
        agentState: Record<string, unknown>
    ): Session {
        const cache = (engine as unknown as { sessionCache: import('./sessionCache').SessionCache }).sessionCache
        return cache.getOrCreateSession(sessionId, metadata, agentState, NAMESPACE)
    }

    beforeEach(() => {
        store = new Store(':memory:')
        engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        capturedExistingSessionId = undefined
        mintedNewId = undefined
        staleReadyPresentAtSpawn = false
        installFakeRunner()
    })

    afterEach(() => {
        engine.stop()
    })

    it('clears stale readiness before spawning the same-id PTY replacement', async () => {
        const sessionId = insertSession(
            'pty-session-stale-ready',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        ;(engine as unknown as { sessionReadyIds: Set<string> }).sessionReadyIds.add(sessionId)

        await engine.reopenSession(sessionId, NAMESPACE)

        expect(staleReadyPresentAtSpawn).toBe(false)
    })

    it('reopening an archived PTY session keeps the same hub session id (no new row, old row intact)', async () => {
        const sessionId = insertSession(
            'pty-session-stable',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId, resumed: true })
        expect(capturedExistingSessionId).toBe(sessionId)
        // Old row still exists (not deleted by a merge).
        expect(store.sessions.getSession(sessionId)).not.toBeNull()
        // The runner was never asked to mint a brand-new row.
        expect(mintedNewId).toBeUndefined()
    })



    it('clears archive metadata on PTY reopen before spawn (#1911 M1)', async () => {
        // Hub store rejects un-archive without allowUnarchive, so reopen must
        // clear archive before spawn (same as non-PTY). Attempt row carries
        // archiveSnapshot for rollback / quarantine durability.
        const sessionId = insertSession(
            'pty-session-archive-clear',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId, resumed: true })
        const metadata = store.sessions.getSession(sessionId)?.metadata as Record<string, unknown> | undefined
        expect(metadata?.lifecycleState).not.toBe('archived')
        expect(metadata?.archivedBy).toBeUndefined()
        expect(metadata?.archiveReason).toBeUndefined()
    })

    it('keeps archiveSnapshot on PTY quarantine after clear-before-spawn (#1911 Major 2)', async () => {
        // Clear-before-spawn + rollbackSafe:false must not lose archive fields —
        // they live on ptyResumeAttempt.archiveSnapshot (mirror Pi).
        const sessionId = insertSession(
            'pty-session-archive-durable',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => {
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }
        ;(engine as any).waitForSessionReady = async () => 'timeout'
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'still_alive'

        const first = await engine.reopenSession(sessionId, NAMESPACE)

        expect(first).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
        const metadata = engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any
        expect(metadata?.lifecycleState).not.toBe('archived')
        expect(metadata?.ptyResumeAttempt).toMatchObject({
            state: 'quarantined',
            machineId: 'machine-x',
            archiveSnapshot: {
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
            },
        })
    })

    it('restores archive from PTY archiveSnapshot when a failed resume child is gone', async () => {
        // Clear-before-spawn drops live archive fields; when the child is then
        // confirmed gone, writePtyResumeAttempt(..., restoreArchive) must put
        // them back from the attempt snapshot (mirror Pi).
        const sessionId = insertSession(
            'pty-session-archive-restore',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'success', sessionId })
        ;(engine as any).waitForSessionActive = async () => false
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'already_gone'

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect((engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any)?.ptyResumeAttempt)
            .toBeUndefined()
        const metadata = engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any
        expect(metadata?.lifecycleState).toBe('archived')
        expect(metadata?.archivedBy).toBe('hub')
        expect(metadata?.archiveReason).toBe('inactivity')
    })

    it('restores archiveCleanupUnconfirmed when a direct PTY resume fails before execution', async () => {
        const sessionId = insertSession(
            'pty-session-direct-resume-unconfirmed',
            baseMetadata({
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
                archiveCleanupUnconfirmed: true,
            }),
            { startingMode: 'pty' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => ({
            type: 'error',
            message: 'spawn refused before child start',
            childStarted: false,
        })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        const metadata = engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any
        expect(metadata?.ptyResumeAttempt).toBeUndefined()
        expect(metadata?.lifecycleState).toBe('archived')
        expect(metadata?.archivedBy).toBe('hub')
        expect(metadata?.archiveReason).toBe('inactivity')
        expect(metadata?.archiveCleanupUnconfirmed).toBe(true)
    })

    it('restores archiveCleanupUnconfirmed when a direct non-PTY Claude resume fails before execution', async () => {
        const sessionId = insertSession(
            'claude-session-direct-resume-unconfirmed',
            baseMetadata({
                flavor: 'claude',
                agySessionId: undefined,
                claudeSessionId: 'claude-native-1',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
                archiveCleanupUnconfirmed: true,
            }),
            { startingMode: 'remote' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => ({
            type: 'error',
            message: 'runner rejected spawn before child start',
            childStarted: false,
        })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        const metadata = engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any
        expect(metadata?.lifecycleState).toBe('archived')
        expect(metadata?.archivedBy).toBe('hub')
        expect(metadata?.archiveReason).toBe('inactivity')
        expect(metadata?.archiveCleanupUnconfirmed).toBe(true)
    })

    it('does not re-archive a non-PTY Claude session when direct resume Runner RPC times out ambiguously', async () => {
        const sessionId = insertSession(
            'claude-session-direct-resume-ambiguous-timeout',
            baseMetadata({
                flavor: 'claude',
                agySessionId: undefined,
                claudeSessionId: 'claude-native-timeout',
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
                archiveCleanupUnconfirmed: true,
            }),
            { startingMode: 'remote' }
        ).id
        // Runner RPC timed out after dispatch: no `childStarted: false` attestation.
        ;(engine as any).rpcGateway.spawnSession = async () => ({
            type: 'error',
            message: 'RPC timeout after dispatch',
        })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
        const metadata = engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any
        // Must stay unarchived so a late-booting child is not refused by bootstrapExistingSession.
        expect(metadata?.lifecycleState).not.toBe('archived')
    })

    it('restores archive metadata on Reopen when Runner spawn handler is missing before dispatch, but preserves fail-closed on ack timeout', async () => {
        // 1. Missing handler in RpcRegistry throws RpcTargetMissingError before emitWithAck ->
        // RpcGateway reports childStarted: false so Reopen restores archived + archiveCleanupUnconfirmed.
        const missingStore = new Store(':memory:')
        const missingRegistry = new RpcRegistry()
        const missingEngine = new SyncEngine(
            missingStore,
            { of: () => ({ sockets: new Map() }) } as never,
            missingRegistry,
            { broadcast() {} } as never
        )
        try {
            ;(missingEngine as any).machineCache = fakeMachineCache()
            const cache = (missingEngine as any).sessionCache as import('./sessionCache').SessionCache
            const missingSession = cache.getOrCreateSession(
                'claude-reopen-missing-handler',
                baseMetadata({
                    flavor: 'claude',
                    agySessionId: undefined,
                    claudeSessionId: 'claude-native-missing',
                    lifecycleState: 'archived',
                    archivedBy: 'hub',
                    archiveReason: 'inactivity',
                    archiveCleanupUnconfirmed: true,
                }),
                { startingMode: 'remote' },
                NAMESPACE
            )

            const missingResult = await missingEngine.reopenSession(missingSession.id, NAMESPACE)
            expect(missingResult).toMatchObject({ type: 'error', code: 'resume_failed' })
            const restored = missingEngine.getSessionByNamespace(missingSession.id, NAMESPACE)?.metadata as any
            expect(restored?.lifecycleState).toBe('archived')
            expect(restored?.archivedBy).toBe('hub')
            expect(restored?.archiveReason).toBe('inactivity')
            expect(restored?.archiveCleanupUnconfirmed).toBe(true)
        } finally {
            missingEngine.stop()
        }

        // 2. Registered handler whose emitWithAck times out is ambiguous ->
        // RpcGateway omits childStarted: false so Reopen stays fail-closed (unarchived).
        const timeoutStore = new Store(':memory:')
        const timeoutRegistry = new RpcRegistry()
        timeoutRegistry.register({ id: 'sock-runner-1' } as never, 'machine-x:spawn-happy-session')
        const timeoutIo = {
            of: () => ({
                sockets: new Map([
                    ['sock-runner-1', {
                        timeout: () => ({
                            emitWithAck: async () => { throw new Error('operation has timed out') }
                        })
                    }]
                ])
            })
        }
        const timeoutEngine = new SyncEngine(
            timeoutStore,
            timeoutIo as never,
            timeoutRegistry,
            { broadcast() {} } as never
        )
        try {
            ;(timeoutEngine as any).machineCache = fakeMachineCache()
            const cache = (timeoutEngine as any).sessionCache as import('./sessionCache').SessionCache
            const timeoutSession = cache.getOrCreateSession(
                'claude-reopen-ack-timeout',
                baseMetadata({
                    flavor: 'claude',
                    agySessionId: undefined,
                    claudeSessionId: 'claude-native-ack-timeout',
                    lifecycleState: 'archived',
                    archivedBy: 'hub',
                    archiveReason: 'inactivity',
                    archiveCleanupUnconfirmed: true,
                }),
                { startingMode: 'remote' },
                NAMESPACE
            )
            expect((timeoutEngine as any).rpcGateway).toBeInstanceOf(RpcGateway)

            const timeoutResult = await timeoutEngine.reopenSession(timeoutSession.id, NAMESPACE)
            expect(timeoutResult).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
            const afterTimeout = timeoutEngine.getSessionByNamespace(timeoutSession.id, NAMESPACE)?.metadata as any
            expect(afterTimeout?.lifecycleState).not.toBe('archived')
            // Archive snapshot persists under pendingResumeArchive with durable attemptId
            // so the cleanup retry is never lost.
            expect(afterTimeout?.pendingResumeArchive?.attemptId).toEqual(expect.any(String))
            expect(afterTimeout?.pendingResumeArchive?.archiveSnapshot).toMatchObject({
                lifecycleState: 'archived',
                archivedBy: 'hub',
                archiveReason: 'inactivity',
                archiveCleanupUnconfirmed: true,
            })

            // 2a. While the timed-out reopen's child is still booting, a cleanup-only retry
            // probes checkResumeAttempt non-destructively (never calling stopRunnerSession),
            // keeps pendingResumeArchive intact, and lets the late child attach.
            const stopCalls: string[] = []
            ;(timeoutEngine as any).rpcGateway.stopRunnerSession = async (_m: string, sid: string) => {
                stopCalls.push(sid)
                return 'stopped' as const
            }
            let probeStatus: 'running' | 'ended' | 'never_started' | 'unknown' | 'unsupported' = 'running'
            ;(timeoutEngine as any).rpcGateway.checkResumeAttempt = async () => probeStatus
            expect(await timeoutEngine.reconcilePendingResumeArchive(timeoutSession.id, NAMESPACE, { mode: 'cleanup_only' }))
                .toBe('running')
            expect(stopCalls).toEqual([])
            expect((timeoutEngine.getSessionByNamespace(timeoutSession.id, NAMESPACE)?.metadata as any)?.pendingResumeArchive)
                .toBeDefined()

            // 2b. Once the Runner confirms the timed-out attempt ended, reconciliation restores
            // the archived lifecycle + pending cleanup marker without needing StopSession.
            probeStatus = 'ended'
            const reconciled = await timeoutEngine.reconcilePendingResumeArchive(timeoutSession.id, NAMESPACE, { mode: 'cleanup_only' })
            expect(reconciled).toBe('restored')
            expect(stopCalls).toEqual([])
            const afterReconcile = timeoutEngine.getSessionByNamespace(timeoutSession.id, NAMESPACE)?.metadata as any
            expect(afterReconcile?.pendingResumeArchive).toBeUndefined()
            expect(afterReconcile?.lifecycleState).toBe('archived')
            expect(afterReconcile?.archiveCleanupUnconfirmed).toBe(true)

            // 2c. If another timed-out reopen occurs and a late child attaches while booting,
            // handleSessionAlive lets it attach and clears pendingResumeArchive without re-archiving.
            const secondTimeout = await timeoutEngine.reopenSession(timeoutSession.id, NAMESPACE)
            expect(secondTimeout).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
            expect((timeoutEngine.getSessionByNamespace(timeoutSession.id, NAMESPACE)?.metadata as any)?.pendingResumeArchive)
                .toBeDefined()
            probeStatus = 'running'
            expect(await timeoutEngine.reconcilePendingResumeArchive(timeoutSession.id, NAMESPACE, { mode: 'cleanup_only' }))
                .toBe('running')
            expect(stopCalls).toEqual([])
            timeoutEngine.handleSessionAlive({ sid: timeoutSession.id, time: Date.now() })
            const afterAttach = timeoutEngine.getSessionByNamespace(timeoutSession.id, NAMESPACE)
            expect(afterAttach?.active).toBe(true)
            expect((afterAttach?.metadata as any)?.pendingResumeArchive).toBeUndefined()
            expect((afterAttach?.metadata as any)?.lifecycleState).not.toBe('archived')
        } finally {
            timeoutEngine.stop()
        }
    })

    it('recovers an undispatched reopen after hub restart on a previously terminal-started Claude session', async () => {
        const sharedStore = new Store(':memory:')
        const fakeIo = { of: () => ({ sockets: new Map() }) } as never
        const engineBeforeRestart = new SyncEngine(
            sharedStore,
            fakeIo,
            new RpcRegistry(),
            { broadcast() {} } as never
        )
        let sessionId!: string
        const undispatchedAttemptId = 'attempt-before-hub-crash'
        try {
            const cache = (engineBeforeRestart as any).sessionCache as import('./sessionCache').SessionCache
            // Previously terminal-started Claude session (not runner-started):
            // StopSession on the Runner has no child and no verified-exit tombstone,
            // so StopSession would return 'unknown' on every retry.
            const session = cache.getOrCreateSession(
                'claude-terminal-hub-crash-before-dispatch',
                baseMetadata({
                    flavor: 'claude',
                    agySessionId: undefined,
                    claudeSessionId: 'claude-native-terminal-1',
                    startedBy: 'terminal',
                    lifecycleState: 'archived',
                    archivedBy: 'hub',
                    archiveReason: 'inactivity',
                }),
                { startingMode: 'remote' },
                NAMESPACE
            )
            sessionId = session.id
            // Simulate Hub persisting pendingResumeArchive right before crashing
            // prior to dispatching SpawnHappySession to the Runner.
            await cache.clearSessionArchiveMetadata(sessionId, {
                pendingResumeArchive: {
                    attemptId: undispatchedAttemptId,
                    machineId: 'machine-x',
                    startedAt: Date.now(),
                    archiveSnapshot: {
                        lifecycleState: 'archived',
                        archivedBy: 'hub',
                        archiveReason: 'inactivity',
                    },
                },
            })
        } finally {
            engineBeforeRestart.stop()
        }

        // Hub restarts against the same persistent SQLite store.
        const engineAfterRestart = new SyncEngine(
            sharedStore,
            fakeIo,
            new RpcRegistry(),
            { broadcast() {} } as never
        )
        try {
            ;(engineAfterRestart as any).machineCache = fakeMachineCache()
            const fencedAttempts = new Set<string>()
            const dispatchedAttemptIds: Array<string | undefined> = []
            ;(engineAfterRestart as any).rpcGateway = {
                stopRunnerSession: async () => 'unknown' as const,
                checkResumeAttempt: async (_machineId: string, attemptId: string) => {
                    fencedAttempts.add(attemptId)
                    return 'never_started' as const
                },
                spawnSession: async (...args: unknown[]) => {
                    const attemptId = args[19] as string | undefined
                    dispatchedAttemptIds.push(attemptId)
                    if (attemptId && fencedAttempts.has(attemptId)) {
                        return { type: 'error' as const, message: 'Resume attempt was cancelled', childStarted: false as const }
                    }
                    queueMicrotask(() => {
                        engineAfterRestart.handleSessionAlive({ sid: sessionId, time: Date.now() })
                    })
                    return { type: 'success' as const, sessionId }
                },
            }

            const result = await engineAfterRestart.reopenSession(sessionId, NAMESPACE)
            expect(result).toEqual({ type: 'success', sessionId, resumed: true })
            expect(fencedAttempts.has(undispatchedAttemptId)).toBe(true)
            expect(dispatchedAttemptIds).toHaveLength(1)
            expect(dispatchedAttemptIds[0]).toBeTruthy()
            expect(dispatchedAttemptIds[0]).not.toBe(undispatchedAttemptId)
            const revived = engineAfterRestart.getSessionByNamespace(sessionId, NAMESPACE)
            expect(revived?.active).toBe(true)
            expect((revived?.metadata as any)?.pendingResumeArchive).toBeUndefined()
        } finally {
            engineAfterRestart.stop()
        }
    })

    it('restores archive from a persisted PTY quarantine snapshot when the child is already gone', async () => {
        const sessionId = insertSession(
            'pty-session-archive-restore-persisted',
            baseMetadata({
                lifecycleState: 'running',
                ptyResumeAttempt: {
                    state: 'quarantined',
                    machineId: 'machine-x',
                    startedAt: 1,
                    archiveSnapshot: {
                        lifecycleState: 'archived',
                        lifecycleStateSince: 100,
                        archivedBy: 'hub',
                        archiveReason: 'inactivity',
                    },
                },
            }),
            { startingMode: 'pty' }
        ).id
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        let spawnCalls = 0
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'already_gone'
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            // After reconcile restores archive, reopen continues into resume —
            // refuse spawn so we can assert the restored archive stuck.
            return { type: 'error', message: 'spawn refused for assert' }
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', message: 'spawn refused for assert' })
        expect(spawnCalls).toBe(1)
        const metadata = engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any
        // resumeSession clear-before-spawn will have cleared again after the
        // reconcile restore; the attempt snapshot must still re-restore on the
        // failed spawn finally path.
        expect(metadata?.ptyResumeAttempt).toBeUndefined()
        expect(metadata?.lifecycleState).toBe('archived')
        expect(metadata?.lifecycleStateSince).toBe(100)
        expect(metadata?.archivedBy).toBe('hub')
        expect(metadata?.archiveReason).toBe('inactivity')
    })

    it('stops a same-id PTY child when the active-state barrier times out', async () => {
        const sessionId = insertSession(
            'pty-session-active-timeout',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => ({ type: 'success', sessionId })
        ;(engine as any).waitForSessionActive = async () => false
        let stoppedSessionId: string | undefined
        ;(engine as any).rpcGateway.stopRunnerSession = async (_machineId: string, sid: string) => {
            stoppedSessionId = sid
            return 'stopped'
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(stoppedSessionId).toBe(sessionId)
        expect((engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any)?.ptyResumeAttempt).toBeUndefined()
    })

    it('stops a same-id PTY child when readiness times out', async () => {
        const sessionId = insertSession(
            'pty-session-ready-timeout',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => {
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }
        ;(engine as any).waitForSessionReady = async () => 'timeout'
        let stoppedSessionId: string | undefined
        ;(engine as any).rpcGateway.stopRunnerSession = async (_machineId: string, sid: string) => {
            stoppedSessionId = sid
            engine.handleSessionEnd({ sid, time: Date.now(), reason: 'error' })
            return 'stopped'
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(stoppedSessionId).toBe(sessionId)
        expect(engine.getSessionByNamespace(sessionId, NAMESPACE)?.active).toBe(false)
    })

    it('persists a quarantine and rejects an immediate retry when the timed-out child stays alive', async () => {
        const sessionId = insertSession(
            'pty-session-still-alive',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        let spawnCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }
        ;(engine as any).waitForSessionReady = async () => 'timeout'
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'still_alive'

        const first = await engine.reopenSession(sessionId, NAMESPACE)
        const second = await engine.reopenSession(sessionId, NAMESPACE)

        expect(first).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
        expect(second).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(spawnCalls).toBe(1)
        expect((engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any)?.ptyResumeAttempt)
            .toMatchObject({ state: 'quarantined', machineId: 'machine-x' })
    })

    it('keeps a persisted PTY quarantine fail-closed across hub restart when the child is still alive', async () => {
        const sessionId = insertSession(
            'pty-session-restart-still-alive',
            baseMetadata({
                lifecycleState: 'running',
                ptyResumeAttempt: { state: 'quarantined', machineId: 'machine-x', startedAt: 1 },
            }),
            { startingMode: 'pty' }
        ).id
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })

        const restarted = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        ;(restarted as any).machineCache = fakeMachineCache()        ;(restarted as any).rpcGateway.stopRunnerSession = async () => 'still_alive'

        const result = await restarted.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect((restarted.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any)?.ptyResumeAttempt)
            .toBeDefined()
        restarted.stop()
    })

    it('reconciles a persisted PTY quarantine after restart when the old child is already gone', async () => {
        const sessionId = insertSession(
            'pty-session-restart-gone',
            baseMetadata({
                lifecycleState: 'running',
                ptyResumeAttempt: { state: 'quarantined', machineId: 'machine-x', startedAt: 1 },
            }),
            { startingMode: 'pty' }
        ).id
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })

        const restarted = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        ;(restarted as any).machineCache = fakeMachineCache()        ;(restarted as any).rpcGateway.stopRunnerSession = async () => 'already_gone'
        ;(restarted as any).rpcGateway.spawnSession = async () => {
            restarted.handleSessionAlive({ sid: sessionId, time: Date.now() })
            restarted.handleSessionReady({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }

        const result = await restarted.reopenSession(sessionId, NAMESPACE)

        expect(result).toEqual({ type: 'success', sessionId, resumed: true })
        expect((restarted.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any)?.ptyResumeAttempt)
            .toBeUndefined()
        restarted.stop()
    })



    it('does not spawn when the durable pre-spawn PTY attempt cannot be written', async () => {
        const sessionId = insertSession(
            'pty-session-attempt-write-fails',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        let spawnCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            return { type: 'success', sessionId }
        }
        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        ;(store.sessions as any).updateSessionMetadata = (...args: any[]) => {
            if (args[1]?.ptyResumeAttempt?.state === 'resuming') return { result: 'not-found' }
            return (originalUpdate as any)(...args)
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(spawnCalls).toBe(0)
    })

    it('does not spawn after pre-spawn marker CAS retries are exhausted', async () => {
        const sessionId = insertSession(
            'pty-session-attempt-cas-exhausted',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        let spawnCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            return { type: 'success', sessionId }
        }
        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        ;(store.sessions as any).updateSessionMetadata = (...args: any[]) => {
            if (args[1]?.ptyResumeAttempt?.state === 'resuming') return { result: 'version-mismatch' }
            return (originalUpdate as any)(...args)
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(spawnCalls).toBe(0)
    })

    it('keeps the durable resuming marker when quarantine transition fails', async () => {
        const sessionId = insertSession(
            'pty-session-transition-fails',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        ;(engine as any).rpcGateway.spawnSession = async () => {
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }
        ;(engine as any).waitForSessionReady = async () => 'timeout'
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'still_alive'
        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        ;(store.sessions as any).updateSessionMetadata = (...args: any[]) => {
            if (args[1]?.ptyResumeAttempt?.state === 'quarantined') return { result: 'not-found' }
            return (originalUpdate as any)(...args)
        }

        const first = await engine.reopenSession(sessionId, NAMESPACE)

        expect(first).toMatchObject({ type: 'error', code: 'resume_failed', rollbackSafe: false })
        expect((engine.getSessionByNamespace(sessionId, NAMESPACE)?.metadata as any)?.ptyResumeAttempt)
            .toMatchObject({ state: 'resuming' })

        const restarted = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        ;(restarted as any).rpcGateway.stopRunnerSession = async () => 'still_alive'
        let spawnCalls = 0
        ;(restarted as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            return { type: 'success', sessionId }
        }
        const retry = await restarted.reopenSession(sessionId, NAMESPACE)
        expect(retry).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(spawnCalls).toBe(0)
        restarted.stop()
    })

    it('does not spawn when clearing a reconciled durable PTY marker fails', async () => {
        const sessionId = insertSession(
            'pty-session-clear-fails',
            baseMetadata({
                lifecycleState: 'running',
                ptyResumeAttempt: { state: 'resuming', machineId: 'machine-x', startedAt: 1 },
            }),
            { startingMode: 'pty' }
        ).id
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'already_gone'
        let spawnCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            return { type: 'success', sessionId }
        }
        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        ;(store.sessions as any).updateSessionMetadata = (...args: any[]) => {
            if (args[1]?.ptyResumeAttempt === undefined) return { result: 'not-found' }
            return (originalUpdate as any)(...args)
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(spawnCalls).toBe(0)
    })

    it('does not spawn after marker-clear CAS retries are exhausted', async () => {
        const sessionId = insertSession(
            'pty-session-clear-cas-exhausted',
            baseMetadata({
                lifecycleState: 'running',
                ptyResumeAttempt: { state: 'resuming', machineId: 'machine-x', startedAt: 1 },
            }),
            { startingMode: 'pty' }
        ).id
        engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
        ;(engine as any).rpcGateway.stopRunnerSession = async () => 'already_gone'
        let spawnCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            return { type: 'success', sessionId }
        }
        const originalUpdate = store.sessions.updateSessionMetadata.bind(store.sessions)
        ;(store.sessions as any).updateSessionMetadata = (...args: any[]) => {
            if (args[1]?.ptyResumeAttempt === undefined) return { result: 'version-mismatch' }
            return (originalUpdate as any)(...args)
        }

        const result = await engine.reopenSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(spawnCalls).toBe(0)
    })

    it('does not reconcile the durable marker owned by a concurrent direct resume', async () => {
        const sessionId = insertSession(
            'pty-session-resume-then-reopen',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        let releaseSpawn!: () => void
        const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve })
        let spawnCalls = 0
        let stopCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            await spawnGate
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            engine.handleSessionReady({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }
        ;(engine as any).rpcGateway.stopRunnerSession = async () => {
            stopCalls += 1
            return 'still_alive'
        }

        const resume = engine.resumeSession(sessionId, NAMESPACE)
        for (let i = 0; i < 20 && spawnCalls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
        const reopenResult = await engine.reopenSession(sessionId, NAMESPACE)
        releaseSpawn()
        const resumeResult = await resume

        expect(reopenResult).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(resumeResult).toMatchObject({ type: 'success', sessionId })
        expect(spawnCalls).toBe(1)
        expect(stopCalls).toBe(0)
    })

    it('serializes concurrent PTY reopen requests without reconciling the owner marker', async () => {
        const sessionId = insertSession(
            'pty-session-reopen-twice',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        let releaseSpawn!: () => void
        const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve })
        let spawnCalls = 0
        let stopCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            await spawnGate
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            engine.handleSessionReady({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }
        ;(engine as any).rpcGateway.stopRunnerSession = async () => {
            stopCalls += 1
            return 'still_alive'
        }

        const first = engine.reopenSession(sessionId, NAMESPACE)
        for (let i = 0; i < 20 && spawnCalls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
        const secondResult = await engine.reopenSession(sessionId, NAMESPACE)
        releaseSpawn()
        const firstResult = await first

        expect(secondResult).toMatchObject({ type: 'error', code: 'resume_failed' })
        expect(firstResult).toMatchObject({ type: 'success', sessionId })
        expect(spawnCalls).toBe(1)
        expect(stopCalls).toBe(0)
    })

    it('serializes concurrent PTY reopen and resume requests before spawning', async () => {
        const sessionId = insertSession(
            'pty-session-concurrent',
            baseMetadata({ lifecycleState: 'archived', archivedBy: 'hub', archiveReason: 'inactivity' }),
            { startingMode: 'pty' }
        ).id
        let releaseSpawn!: () => void
        const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve })
        let spawnCalls = 0
        ;(engine as any).rpcGateway.spawnSession = async () => {
            spawnCalls += 1
            await spawnGate
            engine.handleSessionAlive({ sid: sessionId, time: Date.now() })
            engine.handleSessionReady({ sid: sessionId, time: Date.now() })
            return { type: 'success', sessionId }
        }

        const reopen = engine.reopenSession(sessionId, NAMESPACE)
        for (let i = 0; i < 20 && spawnCalls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
        const resume = engine.resumeSession(sessionId, NAMESPACE)
        releaseSpawn()
        const [reopenResult, resumeResult] = await Promise.all([reopen, resume])

        expect(spawnCalls).toBe(1)
        expect([reopenResult.type, resumeResult.type].sort()).toEqual(['error', 'success'])
    })


})
