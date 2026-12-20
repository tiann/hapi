import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { Session } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

/**
 * tiann/hapi#2950 follow-up: a resume carrying `existingSessionId` is treated
 * by the runner as "this workspace must already exist" by default. That is
 * correct for a genuine resume, but wrong for a session whose prior launch
 * attempt never actually started (no native agent thread, no messages) -
 * canFreshSpawnNeverStartedSession's branch in resumeSessionUnlocked reuses
 * the existing hub row for exactly this case, so it must explicitly tell the
 * runner `approvedNewDirectoryCreation: true` rather than rely on the
 * existingSessionId-implies-resume default.
 */
describe('SyncEngine resume of a never-started session (tiann/hapi#2950)', () => {
    let store: Store
    let engine: SyncEngine

    const NAMESPACE = 'default'

    function fakeMachineCache() {
        return {
            getOnlineMachinesByNamespace: () => [
                { id: 'machine-x', metadata: { host: 'localhost' } }
            ],
            expireInactive: () => {}
        }
    }

    /** approvedNewDirectoryCreation is the 20th positional arg to rpcGateway.spawnSession. */
    function readApprovedNewDirectoryCreation(args: unknown[]): boolean | undefined {
        return args[19] as boolean | undefined
    }

    let capturedApprovedNewDirectoryCreation: boolean | undefined
    let spawnCalled = false

    function installFakeRunner(sessionId: string): void {
        (engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async (...args: unknown[]) => {
                spawnCalled = true
                capturedApprovedNewDirectoryCreation = readApprovedNewDirectoryCreation(args)
                return { type: 'success', sessionId }
            }
    }

    function insertSession(
        tag: string,
        metadata: Record<string, unknown>
    ): Session {
        const cache = (engine as unknown as { sessionCache: import('./sessionCache').SessionCache }).sessionCache
        return cache.getOrCreateSession(tag, metadata, null, NAMESPACE)
    }

    beforeEach(() => {
        store = new Store(':memory:')
        engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        capturedApprovedNewDirectoryCreation = undefined
        spawnCalled = false
    })

    afterEach(() => {
        engine.stop()
    })

    it('explicitly approves directory creation for a session whose launch never started', async () => {
        const sessionId = insertSession('claude-never-started', {
            path: '/tmp/never-created-yet',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude'
            // No claudeSessionId: no native thread ever started.
            // No messages written: getFirstMessages returns [].
        }).id
        installFakeRunner(sessionId)

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(spawnCalled).toBe(true)
        expect(result.type).toBe('success')
        expect(capturedApprovedNewDirectoryCreation).toBe(true)
    })

    it('leaves approvedNewDirectoryCreation unset for a genuine resume with a native thread', async () => {
        const sessionId = insertSession('claude-genuine-resume', {
            path: '/tmp/already-resumed-before',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1'
        }).id
        installFakeRunner(sessionId)

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(spawnCalled).toBe(true)
        expect(result.type).toBe('success')
        // Unset, not false: the runner's own isResumeSpawn() default (not an
        // explicit override) is what should gate this ordinary resume.
        expect(capturedApprovedNewDirectoryCreation).toBeUndefined()
    })

    it('restores archive metadata when a direct resume of an archived session is rejected pre-launch', async () => {
        // resumeSessionUnlocked clears archive metadata before spawning so
        // the CLI does not refuse an archived row. Before this fix, a
        // direct engine.resumeSession() call (as opposed to
        // engine.reopenSession(), which already wraps the archived case
        // with a snapshot/restore pair) had no equivalent rollback, so a
        // rejected pre-launch spawn - newly reachable via the
        // missing-workspace approval gate this PR adds - left the row
        // unarchived with a failed resume instead of back in its original
        // archived state.
        const sessionId = insertSession('claude-archived-rejected', {
            path: '/tmp/missing-workspace',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1',
            lifecycleState: 'archived',
            archivedBy: 'user',
            archiveReason: 'manual'
        }).id
        ;(engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async () => ({ type: 'error', message: 'workspace missing', childStarted: false })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result.type).toBe('error')
        const after = engine.getSession(sessionId)
        expect(after?.metadata?.lifecycleState).toBe('archived')
        expect(after?.metadata?.archivedBy).toBe('user')
        expect(after?.metadata?.archiveReason).toBe('manual')
    })

    it('does not restore archive metadata when a direct resume fails with a genuinely ambiguous outcome', async () => {
        // The restore above is correct only because childStarted:false is a
        // confirmed fact. A spawn failure that carries no such confirmation
        // (a generic RPC error, a timeout) must NOT be treated the same way
        // - the launch might still be starting or might have actually
        // started, and prematurely restoring 'archived' over that would
        // race a resume that could still complete. rollbackSafe:false on
        // the returned error is what tells resumeSession() to skip the
        // restore in exactly this case.
        const sessionId = insertSession('claude-archived-ambiguous', {
            path: '/tmp/some-workspace',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1',
            lifecycleState: 'archived',
            archivedBy: 'user',
            archiveReason: 'manual'
        }).id
        ;(engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async () => ({ type: 'error', message: 'connection lost' })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', rollbackSafe: false })
        const after = engine.getSession(sessionId)
        expect(after?.metadata?.lifecycleState).not.toBe('archived')
    })

    for (const code of ['agent_unavailable', 'outside_workspace_roots'] as const) {
        it(`restores archive metadata for a direct resume rejected pre-exec with code ${code}`, async () => {
            // Both codes are pre-exec checks in the runner's spawnSessionOnce
            // (agent availability, workspace-roots validation) that return
            // before ever touching the workspace or forking a process. No
            // child could have started, independent of whether this
            // particular response happens to also carry childStarted:false -
            // so the rollback must treat these as confirmed, not ambiguous.
            const sessionId = insertSession(`claude-archived-${code}`, {
                path: '/tmp/some-workspace',
                host: 'localhost',
                machineId: 'machine-x',
                flavor: 'claude',
                claudeSessionId: 'native-thread-1',
                lifecycleState: 'archived',
                archivedBy: 'user',
                archiveReason: 'manual'
            }).id
            ;(engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()
            ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
            ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
                async () => ({ type: 'error', message: 'rejected pre-exec', code })

            const result = await engine.resumeSession(sessionId, NAMESPACE)

            expect(result.type).toBe('error')
            const after = engine.getSession(sessionId)
            expect(after?.metadata?.lifecycleState).toBe('archived')
        })
    }

    it('restores archive metadata for a direct resume whose wrapper exited before its startup webhook', async () => {
        // childExited:true is a different confirmed fact from
        // childStarted:false: the runner observed this OS process's own
        // exit event, so the child DID run and then genuinely stopped.
        // Just as safe to restore over as a confirmed pre-exec rejection.
        const sessionId = insertSession('claude-archived-exited-before-webhook', {
            path: '/tmp/some-workspace',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1',
            lifecycleState: 'archived',
            archivedBy: 'user',
            archiveReason: 'manual'
        }).id
        ;(engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => true
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async () => ({ type: 'error', message: 'exited before webhook', childExited: true })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result.type).toBe('error')
        const after = engine.getSession(sessionId)
        expect(after?.metadata?.lifecycleState).toBe('archived')
        expect(after?.metadata?.archivedBy).toBe('user')
        expect(after?.metadata?.archiveReason).toBe('manual')
    })

    it('does not restore archive metadata when a resumed session never confirms activity within the timeout', async () => {
        // waitForSessionActive is a flat poll of elapsed time, not a
        // termination check - a spawn RPC that reported success but never
        // confirmed activity is genuinely ambiguous for a plain (non-PTY,
        // non-Pi-native-ready) resume: the agent may still be starting up
        // (slow cold start, disk, model warm-up) and could become active
        // seconds later. Restoring 'archived' over that races a launch
        // that might still complete, exactly like the confirmed-vs-ambiguous
        // bug class fixed earlier in this file for the pre-spawn case.
        const sessionId = insertSession('claude-archived-never-active', {
            path: '/tmp/some-workspace',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1',
            lifecycleState: 'archived',
            archivedBy: 'user',
            archiveReason: 'manual'
        }).id
        ;(engine as unknown as { machineCache: unknown }).machineCache = fakeMachineCache()
        ;(engine as unknown as { waitForSessionActive: unknown }).waitForSessionActive = async () => false
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async () => ({ type: 'success', sessionId })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({ type: 'error', rollbackSafe: false })
        const after = engine.getSession(sessionId)
        expect(after?.metadata?.lifecycleState).not.toBe('archived')
    })
})
