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

    it('attempts a fresh spawn but does not auto-approve directory creation for a session that already registered a hostPid', async () => {
        // A remote Claude session can register its process (hostPid) before
        // its first prompt, then close without ever binding a native thread
        // or writing a message - matching canFreshSpawnNeverStartedSession's
        // other two conditions even though a process genuinely launched and
        // its workspace may already be in use. There is still no native
        // thread to resume into, so a fresh spawn is still the only option -
        // but it must not skip the missing-workspace approval gate the way a
        // genuinely untouched row can, or a deleted workspace gets silently
        // recreated. A present workspace must still resume successfully: the
        // approval gate only fires when the directory is actually missing.
        const sessionId = insertSession('claude-registered-pid', {
            path: '/tmp/already-launched-once',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            hostPid: 4242
        }).id
        installFakeRunner(sessionId)

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(spawnCalled).toBe(true)
        expect(result.type).toBe('success')
        // Unset, not true: the runner's own isResumeSpawn() default (which
        // requires the directory to already exist) is what should gate this
        // attempt, not an explicit auto-create override.
        expect(capturedApprovedNewDirectoryCreation).toBeUndefined()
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

    it('restores archive metadata when a plain /resume is rejected for a missing workspace', async () => {
        // #1911 M1 clears archived lifecycle immediately before spawn so the
        // CLI is not refused - fine for a resume that goes on to succeed,
        // but a confirmed non-start (this PR's own new missing-workspace
        // rejection) never activates the row. Without a restore, the
        // session is left inactive AND no longer archived - neither resumed
        // nor archived. Pi/PTY resumes carry their own attempt-row snapshot
        // and reconciliation; this is the plain path, which has none.
        const sessionId = insertSession('claude-archived-workspace-gone', {
            path: '/tmp/already-resumed-before',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1',
            lifecycleState: 'archived',
            archivedBy: 'user',
            archiveReason: 'manual',
            lifecycleStateSince: 1700000000000
        }).id
        installFakeRunner(sessionId)
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async () => ({ type: 'error', message: 'workspace missing', childStarted: false, workspaceMissing: true })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result.type).toBe('error')
        const after = engine.getSession(sessionId)
        expect(after?.active).toBe(false)
        expect(after?.metadata?.lifecycleState).toBe('archived')
        expect(after?.metadata?.archivedBy).toBe('user')
        expect(after?.metadata?.archiveReason).toBe('manual')
    })

    it('tells the user to resume or archive, not retry a fork, when the workspace is gone', async () => {
        // The gateway's missing-workspace message is caller-specific past
        // its shared diagnostic text. A resumed session has no "fork" to
        // retry - the resume caller appends its own next action.
        const sessionId = insertSession('claude-resume-workspace-gone', {
            path: '/tmp/already-resumed-before',
            host: 'localhost',
            machineId: 'machine-x',
            flavor: 'claude',
            claudeSessionId: 'native-thread-1'
        }).id
        installFakeRunner(sessionId)
        ;(engine as unknown as { rpcGateway: { spawnSession: unknown } }).rpcGateway.spawnSession =
            async () => ({ type: 'error', message: 'workspace missing', childStarted: false, workspaceMissing: true })

        const result = await engine.resumeSession(sessionId, NAMESPACE)

        expect(result).toMatchObject({
            type: 'error',
            message: 'workspace missing Resume again once it exists, or archive this session if you cannot restore it.'
        })
    })
})
