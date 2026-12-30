import { describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { Store } from '../store'
import type { WebAppEnv } from '../web/middleware/auth'
import { createSessionsRoutes } from '../web/routes/sessions'
import { SyncEngine } from './syncEngine'
import { ArchiveCleanupError } from './archiveCleanupError'
import { RpcRegistry } from '../socket/rpcRegistry'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import type { RpcGateway } from './rpcGateway'
import type { ForkArchivedCodexRequest } from '@hapi/protocol/apiTypes'

function fixture() {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    const machineId = randomUUID()
    engine.getOrCreateMachine(machineId, { host: 'test', platform: 'win32', happyCliVersion: '1',
        capabilities: [MACHINE_CAPABILITIES.ForkArchivedCodex] }, null, 'ns')
    engine.handleMachineAlive({ machineId, time: Date.now() })
    const source = engine.getOrCreateSession('archived', { path: '/work', host: 'test', machineId, flavor: 'codex',
        lifecycleState: 'archived', archivedBy: 'hub', codexSessionId: 'native-source',
        conversationHistoryTurns: { boundary: 'turn-2' }, conversationHistoryPoints: { boundary: true }
    }, null, 'ns')
    store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'old prompt' } }, 'boundary')
    store.messages.markMessagesInvoked(source.id, ['boundary'], Date.now())
    const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    let forks = 0, spawns = 0
    rpc.forkArchivedCodex = async (_machine, request) => {
        forks++
        expect(request.sourceSessionId).toBe(source.id)
        expect(engine.getSession(source.id)?.active).toBe(false)
        expect(engine.getSession(source.id)?.metadata?.lifecycleState).toBe('archived')
        return { nativeSessionId: 'native-child' }
    }
    rpc.spawnSession = async (...args) => {
        spawns++
        const id = args[12]!
        engine.handleSessionAlive({ sid: id, time: Date.now(), mode: 'remote' })
        engine.handleSessionReady({ sid: id, time: Date.now() })
        return { type: 'success', sessionId: id }
    }
    return { engine, store, source, machineId, rpc, counts: () => ({ forks, spawns }) }
}

describe('archived Codex fork coordination', () => {
    it('refuses local resume discovery of a CLI-archived source while its fork child is starting', async () => {
        const f = fixture()
        let entered!: () => void
        const spawning = new Promise<void>(resolve => { entered = resolve })
        let childId = ''
        try {
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { ...current.metadata as object, archivedBy: 'cli' }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            f.rpc.spawnSession = async (...args) => {
                childId = args[12]!
                f.engine.handleSessionAlive({ sid: childId, time: Date.now(), mode: 'remote' })
                entered()
                return { type: 'success', sessionId: childId }
            }
            const pending = f.engine.forkConversation(f.source.id, 'ns')
            await spawning
            expect(f.engine.resolveLocalResumeTarget(f.source.id, 'ns')).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(f.engine.resolveLocalResumeTarget(childId, 'ns')).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(f.engine.getSession(f.source.id)?.active).toBe(false)
            f.engine.handleSessionReady({ sid: childId, time: Date.now() })
            expect((await pending).type).toBe('success')
            expect(f.engine.resolveLocalResumeTarget(f.source.id, 'ns').type).toBe('success')
        } finally { f.engine.stop() }
    })
    it('keeps an unconfirmed resume fenced across sparse metadata and late activation until native ready', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            const result = await f.engine.resumeSession(f.source.id, 'ns')
            expect(result).toMatchObject({ type: 'error', rollbackSafe: false })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toEqual({ machineId: f.machineId, nativeSessionId: 'native-source' })
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { path: '/work', host: 'test' }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            f.engine.handleSessionAlive({ sid: f.source.id, time: Date.now(), mode: 'remote' })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.counts().forks).toBe(0)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            f.engine.handleSessionReady({ sid: f.source.id, time: Date.now() })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('never stops an unconfirmed Codex process on retry, even across Hub restart', async () => {
        const f = fixture()
        let restarted: SyncEngine | undefined
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            await f.engine.reopenSession(f.source.id, 'ns')
            f.engine.stop()
            restarted = new SyncEngine(f.store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            expect((await restarted.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const rpc = (restarted as unknown as { rpcGateway: RpcGateway }).rpcGateway
            let stops = 0
            rpc.stopRunnerSession = async () => { stops++; throw new Error('ack lost') }
            expect(await restarted.resumeSession(f.source.id, 'ns')).toMatchObject({ type: 'error', rollbackSafe: false })
            restarted.handleSessionAlive({ sid: f.source.id, time: Date.now(), mode: 'remote' })
            expect((await restarted.reopenSession(f.source.id, 'ns')).type).toBe('error')
            expect(stops).toBe(0)
            expect(restarted.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
            restarted.handleSessionReady({ sid: f.source.id, time: Date.now() })
            expect((await restarted.reopenSession(f.source.id, 'ns')).type).toBe('success')
            expect(restarted.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { restarted?.stop(); f.engine.stop() }
    })

    it('releases confirmed pre-start failure immediately and permits an archived fork', async () => {
        const f = fixture()
        try {
            const spawn = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'confirmed refusal', childStarted: false })
            await f.engine.reopenSession(f.source.id, 'ns')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
            f.rpc.spawnSession = spawn
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })

    it('lets the archive endpoint recover a session whose reopen never came online', async () => {
        const f = fixture()
        try {
            const startAgain = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'ack lost' })
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('error')
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => 'already_gone'
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => { c.set('namespace', 'ns'); await next() })
            app.route('/api', createSessionsRoutes(() => f.engine))
            const response = await app.request(`/api/sessions/${f.source.id}/archive`, { method: 'POST' })
            expect(response.status).toBe(200)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
            f.rpc.spawnSession = startAgain
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })

    it('finishes an interrupted archive of a terminal session with an unconfirmed start', async () => {
        const f = fixture()
        try {
            const row = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { ...row.metadata as object, startedBy: 'terminal',
                codexResumePending: { machineId: f.machineId, nativeSessionId: 'native-source' } }, row.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.lifecycleState).toBe('archived')
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => 'already_gone'
            const app = new Hono<WebAppEnv>()
            app.use('*', async (c, next) => { c.set('namespace', 'ns'); await next() })
            app.route('/api', createSessionsRoutes(() => f.engine))
            const response = await app.request(`/api/sessions/${f.source.id}/archive`, { method: 'POST' })
            expect(response.status).toBe(200)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('keeps an unconfirmed resume fenced until archive proves Runner termination', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'startup unconfirmed' })
            await f.engine.resumeSession(f.source.id, 'ns')
            f.rpc.killSession = async () => ({})
            f.rpc.stopRunnerSession = async () => 'unknown'
            const archiveFailure = await f.engine.archiveSession(f.source.id).catch(error => error)
            expect(archiveFailure).toBeInstanceOf(ArchiveCleanupError)
            expect(archiveFailure).toMatchObject({ code: 'archive-cleanup-unconfirmed', status: 409 })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeDefined()
            f.rpc.stopRunnerSession = async () => 'already_gone'
            await f.engine.archiveSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexResumePending).toBeUndefined()
            expect(f.engine.getSession(f.source.id)?.metadata?.lifecycleState).toBe('archived')
        } finally { f.engine.stop() }
    })

    it.each(['resume', 'reopen'])('rejects a fork while an earlier %s is awaiting startup confirmation', async action => {
        const f = fixture()
        let finish!: () => void
        let spawned!: () => void
        const entered = new Promise<void>(resolve => { spawned = resolve })
        const gate = new Promise<void>(resolve => { finish = resolve })
        f.rpc.spawnSession = async (...args) => {
            spawned()
            await gate
            f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
            f.engine.handleSessionReady({ sid: args[12]!, time: Date.now() })
            return { type: 'success', sessionId: args[12]! }
        }
        try {
            const pending = action === 'resume' ? f.engine.resumeSession(f.source.id, 'ns') : f.engine.reopenSession(f.source.id, 'ns')
            await entered
            const fork = await f.engine.forkConversation(f.source.id, 'ns', 'boundary')
            expect(fork.type).toBe('error')
            expect(f.counts().forks).toBe(0)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            finish()
            expect((await pending).type).toBe('success')
            // The startup lock is released after confirmation, even though the
            // original source is now active.
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('success')
        } finally { finish(); f.engine.stop() }
    })

    it.each(['resume', 'reopen'])('coalesces concurrent %s requests so parallel callers share in-flight startup', async action => {
        const f = fixture()
        let finish!: () => void
        let spawned!: () => void
        const entered = new Promise<void>(resolve => { spawned = resolve })
        const gate = new Promise<void>(resolve => { finish = resolve })
        let spawnCount = 0
        f.rpc.spawnSession = async (...args) => {
            spawnCount++
            spawned()
            await gate
            f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
            f.engine.handleSessionReady({ sid: args[12]!, time: Date.now() })
            return { type: 'success', sessionId: args[12]! }
        }
        try {
            const call = () => action === 'resume' ? f.engine.resumeSession(f.source.id, 'ns') : f.engine.reopenSession(f.source.id, 'ns')
            const first = call()
            await entered
            const second = call()
            finish()
            const [r1, r2] = await Promise.all([first, second])
            expect(r1.type).toBe('success')
            expect(r2.type).toBe('success')
            expect(spawnCount).toBe(1)
        } finally { finish(); f.engine.stop() }
    })

    it('releases a fresh ownership rejection so source reconnection cannot trap lifecycle actions', async () => {
        const f = fixture()
        try {
            f.rpc.forkArchivedCodex = async () => {
                f.engine.handleSessionAlive({ sid: f.source.id, time: Date.now(), mode: 'remote' })
                return { error: 'Thread belongs to another Codex runtime', rollbackSafe: true }
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })
    it.each(['offline', 'old-runner', 'queued', 'diverged', 'missing-native'])('rejects %s before reserving a child', async condition => {
        const f = fixture()
        try {
            if (condition === 'offline') f.engine.getMachine(f.machineId)!.active = false
            if (condition === 'old-runner') f.engine.getMachine(f.machineId)!.metadata!.capabilities = []
            if (condition === 'queued') f.store.messages.addMessage(f.source.id, { role: 'user', content: 'not invoked' }, 'queued')
            if (condition === 'diverged' || condition === 'missing-native') {
                const current = f.store.sessions.getSession(f.source.id)!
                f.store.sessions.updateSessionMetadata(f.source.id, {
                    ...current.metadata as Record<string, unknown>,
                    ...(condition === 'diverged' ? { conversationHistoryDiverged: true } : { codexSessionId: null })
                }, current.metadataVersion, 'ns')
                ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.counts()).toEqual({ forks: 0, spawns: 0 })
        } finally { f.engine.stop() }
    })

    it('refuses an attached runtime source before the other eligibility checks', async () => {
        const f = fixture()
        try {
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, {
                ...current.metadata as Record<string, unknown>,
                codexRuntime: { kind: 'attached', bindingId: randomUUID(), state: 'detached' },
                codexSessionId: null
            }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            // The attached refusal must win even though the source would
            // also fail the later eligibility guard (no native session id).
            expect(await f.engine.forkConversation(f.source.id, 'ns')).toEqual({
                type: 'error',
                message: 'Fork external threads in the owning desktop, then use hapi attach. The source was not reopened; retry the same fork to reconcile a pending operation.'
            })
            expect(f.counts()).toEqual({ forks: 0, spawns: 0 })
        } finally { f.engine.stop() }
    })

    it('preserves a pending reservation across sparse CLI writes and releases it explicitly after success', async () => {
        const f = fixture()
        try {
            const actual = f.rpc.forkArchivedCodex
            f.rpc.forkArchivedCodex = async (machine, request) => {
                const current = f.store.sessions.getSession(f.source.id)!
                const write = f.store.sessions.updateSessionMetadata(f.source.id,
                    { path: '/work', host: 'test' }, current.metadataVersion, 'ns')
                expect(write.result).toBe('success')
                const saved = f.store.sessions.getSession(f.source.id)!.metadata as Record<string, unknown>
                expect(saved.codexArchivedFork).toBeDefined()
                return actual.call(f.rpc, machine, request)
            }
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })
    it('clears a reservation when native validation proves no mutation occurred', async () => {
        const f = fixture()
        try {
            f.rpc.forkArchivedCodex = async () => ({ error: 'Native source history is missing', rollbackSafe: true })
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.counts().spawns).toBe(0)
        } finally { f.engine.stop() }
    })
    it('creates one independent child without activating or altering archived source history', async () => {
        const f = fixture()
        try {
            const before = f.store.messages.getAllMessages(f.source.id)
            const result = await f.engine.forkConversation(f.source.id, 'ns', 'boundary')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            const child = f.engine.getSession(result.sessionId)!
            expect(child.metadata?.forkedFrom).toBe(f.source.id)
            expect(child.metadata?.codexSessionId).toBe('native-child')
            expect(child.active).toBe(true)
            expect(f.engine.getSession(f.source.id)?.active).toBe(false)
            expect(f.engine.getSession(f.source.id)?.metadata?.lifecycleState).toBe('archived')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.store.messages.getAllMessages(f.source.id)).toEqual(before)
            expect(f.counts()).toEqual({ forks: 1, spawns: 1 })
        } finally { f.engine.stop() }
    })

    it('persists the reservation after lost native response, blocking reopen and delete until retry', async () => {
        const f = fixture()
        try {
            const actual = f.rpc.forkArchivedCodex
            let firstOperation: string | undefined
            f.rpc.forkArchivedCodex = async (_machine, request) => {
                firstOperation = request.operationId
                throw new Error('connection lost')
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect((await f.engine.reopenSession(f.source.id, 'ns')).type).toBe('error')
            expect((await f.engine.resumeSession(f.source.id, 'ns')).type).toBe('error')
            await expect(f.engine.deleteSession(f.source.id)).rejects.toThrow('pending')
            const reserved = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            expect((await f.engine.reopenSession(reserved, 'ns')).type).toBe('error')
            expect((await f.engine.forkConversation(reserved, 'ns')).type).toBe('error')
            await expect(f.engine.archiveSession(reserved)).rejects.toThrow('in progress')
            await expect(f.engine.deleteSession(reserved)).rejects.toThrow('pending')
            f.rpc.forkArchivedCodex = async (machine, request) => {
                expect(request.operationId).toBe(firstOperation!)
                return actual.call(f.rpc, machine, request)
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('success')
        } finally { f.engine.stop() }
    })

    it('lets the user discard an unrecoverable reservation by deleting the provisional child', async () => {
        // Unlike the uncertain-outcome case above (connection lost - still
        // might succeed, so delete stays blocked), a CONFIRMED pre-exec
        // rejection (e.g. the missing-workspace approval gate) is never
        // going to recover on retry if the workspace itself can't be
        // restored. The user needs a way out instead of being stuck
        // retrying forever with assertSessionDeletable refusing both the
        // source and the provisional child.
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.confirmedRejected).toBe(true)

            await f.engine.deleteSession(childId)
            expect(f.engine.getSession(childId)).toBeUndefined()
            // Deleting the provisional child also discards the now-dangling
            // reservation on the source, rather than leaving it pointing at
            // a session that no longer exists.
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('also discards the provisional child when the source is deleted first', async () => {
        // The source-first path: without this, the child survives with a
        // forkedFrom reference to a session that no longer exists, visible
        // in the session list with nothing pointing back at it.
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.confirmedRejected).toBe(true)

            await f.engine.deleteSession(f.source.id)
            expect(f.engine.getSession(f.source.id)).toBeUndefined()
            expect(f.engine.getSession(childId)).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('never cascades into a session outside the source namespace, even with a matching forkedFrom', async () => {
        // codexArchivedFork is hub-owned (CLI metadata writes can't forge
        // it), but this proves the namespace-scoped lookup independently:
        // even a victim that DOES persist forkedFrom back must not be
        // touched if it lives in a different namespace than the source.
        const f = fixture()
        try {
            const victim = f.engine.getOrCreateSession('victim', {
                path: '/tmp/victim', host: 'test', machineId: f.machineId, flavor: 'claude',
                forkedFrom: f.source.id
            }, null, 'other-ns')

            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, {
                ...current.metadata as object,
                codexArchivedFork: { ...(current.metadata as { codexArchivedFork: object }).codexArchivedFork, childSessionId: victim.id }
            }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.confirmedRejected).toBe(true)

            await f.engine.deleteSession(f.source.id)
            expect(f.engine.getSession(f.source.id)).toBeUndefined()
            expect(f.engine.getSessionByNamespace(victim.id, 'other-ns')).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('never cascades into a same-namespace session that does not persist the relationship back', async () => {
        // Same-namespace counterpart: a victim that lives alongside the
        // source but never recorded forkedFrom back to it must not be
        // touched either - the relationship has to be mutual, not just a
        // one-directional pointer from the source's own reservation.
        const f = fixture()
        try {
            const victim = f.engine.getOrCreateSession('victim-same-ns', {
                path: '/tmp/victim', host: 'test', machineId: f.machineId, flavor: 'claude'
                // No forkedFrom: this session was never actually forked from anything.
            }, null, 'ns')

            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, {
                ...current.metadata as object,
                codexArchivedFork: { ...(current.metadata as { codexArchivedFork: object }).codexArchivedFork, childSessionId: victim.id }
            }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.confirmedRejected).toBe(true)

            await f.engine.deleteSession(f.source.id)
            expect(f.engine.getSession(f.source.id)).toBeUndefined()
            expect(f.engine.getSession(victim.id)).toBeDefined()
        } finally { f.engine.stop() }
    })

    it('preserves the reservation and both rows when the provisional child has an attached job running', async () => {
        // Clearing the reservation and deleting the source first cannot be
        // undone if the child then turns out to be blocked - that would
        // leave it permanently orphaned with no reservation left to retry
        // or reconcile through. Check both rows' constraints before
        // touching anything.
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            f.store.sessionJobs.upsert(childId, 'beets', { label: 'beets import', status: 'running', remaining: 4 })

            await expect(f.engine.deleteSession(f.source.id)).rejects.toThrow('attached job')
            expect(f.engine.getSession(f.source.id)).toBeDefined()
            expect(f.engine.getSession(childId)).toBeDefined()
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.childSessionId).toBe(childId)
        } finally { f.engine.stop() }
    })

    it('preserves the reservation when deleting the blocked child directly, not just source-first', async () => {
        // The other direction of the same hazard: deleting the child
        // directly still reaches the reservation (from the child's own
        // forkedFrom side), so the precondition must also check sessionId
        // itself here, not only the cascade target computed when deleting
        // the source - otherwise the reservation gets cleared before the
        // child's own delete call rejects on its attached job.
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            f.store.sessionJobs.upsert(childId, 'beets', { label: 'beets import', status: 'running', remaining: 4 })

            await expect(f.engine.deleteSession(childId)).rejects.toThrow('attached job')
            expect(f.engine.getSession(f.source.id)).toBeDefined()
            expect(f.engine.getSession(childId)).toBeDefined()
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.childSessionId).toBe(childId)
        } finally { f.engine.stop() }
    })

    it('rejects assertSessionDeletable up front for a blocked child, not just deleteSession', async () => {
        // assertSessionDeletable is the preflight other callers rely on
        // (e.g. duplicate consolidation in codexExtras.ts, which copies
        // messages and transfers jobs BEFORE its own later deleteSession
        // call) - it must reject before any such caller mutates sessions,
        // not only inside deleteSession itself after the fact.
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            f.store.sessionJobs.upsert(childId, 'beets', { label: 'beets import', status: 'running', remaining: 4 })

            expect(() => f.engine.assertSessionDeletable(f.source.id)).toThrow('attached job')
            expect(() => f.engine.assertSessionDeletable(childId)).toThrow('attached job')
        } finally { f.engine.stop() }
    })

    it('re-protects the reservation once a fresh retry makes the outcome uncertain again', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.confirmedRejected).toBe(true)

            // A retry's outcome is uncertain until it, too, is confirmed -
            // the discard window from the PREVIOUS rejection must not carry
            // forward across a fresh attempt. The metadata update clearing
            // it happens synchronously before the spawn RPC, so throwing
            // from the mock (rather than resolving ambiguously, which would
            // fall into the unrelated 90s slow-runner poll) still proves it.
            f.rpc.spawnSession = async () => { throw new Error('rpc transport failed') }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork?.confirmedRejected).toBeUndefined()
            await expect(f.engine.deleteSession(childId)).rejects.toThrow('pending')
        } finally { f.engine.stop() }
    })

    it('reconciles a failed launcher and reuses its native child without another fork', async () => {
        const f = fixture()
        try {
            const actual = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'launcher rejected', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            // A confirmed childStarted:false rejection already proved nothing
            // started, so the retry does not need StopSession to confirm it -
            // mark any call as a failure to prove it is skipped.
            f.rpc.stopRunnerSession = async () => { throw new Error('stop RPC should not be called for a confirmed non-start') }
            f.rpc.spawnSession = actual
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result).toEqual({ type: 'success', sessionId: childId })
            expect(f.counts().forks).toBe(1)
        } finally { f.engine.stop() }
    })

    it('retries a childStarted:false rejection without needing StopSession to confirm anything', async () => {
        // tiann/hapi#2950: a runner rejecting pre-exec (e.g. the
        // missing-workspace approval gate) never registers a PID for this
        // child, so its real stopRunnerSession would report 'unknown' -
        // distinct from the 'already_gone' this suite's other cases assume.
        // The hub must still allow the retry since its own record confirms
        // the child never went active, or an archived Codex fork whose
        // source workspace was legitimately missing could never recover.
        // This is no longer achieved by accepting an unconfirmed 'unknown'
        // StopSession reply (that also accepted a genuinely ambiguous
        // retry with no childStarted response at all) - the confirmed
        // rejection instead persists spawnAttempted:false, so the retry
        // skips the StopSession gate entirely.
        const f = fixture()
        try {
            const actual = f.rpc.spawnSession
            f.rpc.spawnSession = async () => ({ type: 'error', message: 'workspace missing', childStarted: false })
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const childId = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            expect(f.engine.getSession(childId)?.active).toBe(false)
            let stopCalled = false
            f.rpc.stopRunnerSession = async () => { stopCalled = true; return 'unknown' }
            f.rpc.spawnSession = actual
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result).toEqual({ type: 'success', sessionId: childId })
            expect(stopCalled).toBe(false)
        } finally { f.engine.stop() }
    })

    it('tells the user to retry the same fork, not resume, when the workspace is gone', async () => {
        // The gateway's missing-workspace message is caller-specific past
        // its shared diagnostic text - a fork has no child session to
        // resume into, so appending "resume again" (the resume caller's
        // own instruction) would send the user to a dead end.
        const f = fixture()
        try {
            f.rpc.spawnSession = async () => ({
                type: 'error', message: 'workspace missing', childStarted: false, workspaceMissing: true
            })
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result).toEqual({
                type: 'error',
                message: 'workspace missing Restore the workspace, then retry the same fork. The source was not reopened; retry the same fork to reconcile a pending operation.'
            })
        } finally { f.engine.stop() }
    })

    it('keeps an unconfirmed archived-fork launcher fenced on retry when StopSession cannot confirm it stopped', async () => {
        // Unlike the confirmed childStarted:false case above, an ambiguous
        // rejection (no childStarted field at all - the launcher's outcome
        // was never actually confirmed) must not be treated the same way.
        // The old condition accepted any 'unknown' StopSession reply
        // whenever the child was inactive, regardless of whether the prior
        // attempt had been confirmed - letting a retry launch a second
        // engine for the same native thread while the first may still be
        // starting.
        const f = fixture()
        try {
            const childId = randomUUID()
            const operationId = randomUUID()
            f.engine.getOrCreateSession(`archived-fork:${operationId}`, {
                path: '/work', host: 'test', machineId: f.machineId, flavor: 'codex',
                forkedFrom: f.source.id, startedBy: 'runner'
            }, null, 'ns', undefined, undefined, undefined, childId)
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, {
                ...current.metadata as object,
                codexArchivedFork: { operationId, childSessionId: childId, spawnAttempted: true }
            }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)

            f.rpc.stopRunnerSession = async () => 'unknown'
            let spawnCalled = false
            f.rpc.spawnSession = async (...args) => { spawnCalled = true; return { type: 'success', sessionId: args[12]! } }

            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result).toMatchObject({
                type: 'error',
                message: 'Previous fork launcher outcome is unconfirmed; retry after cleanup. The source was not reopened; retry the same fork to reconcile a pending operation.'
            })
            expect(spawnCalled).toBe(false)
        } finally { f.engine.stop() }
    })

    it('retries an interrupted historical fork with its reserved native boundary after sparse metadata replacement', async () => {
        const f = fixture()
        try {
            let original: ForkArchivedCodexRequest | undefined
            f.rpc.forkArchivedCodex = async (_machine, request) => {
                original = structuredClone(request)
                throw new Error('native response lost')
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns', 'boundary')).type).toBe('error')
            const current = f.store.sessions.getSession(f.source.id)!
            f.store.sessions.updateSessionMetadata(f.source.id, { path: '/work', host: 'test' }, current.metadataVersion, 'ns')
            ;(f.engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(f.source.id)
            expect(f.engine.getSession(f.source.id)?.metadata?.conversationHistoryTurns).toBeUndefined()
            f.rpc.forkArchivedCodex = async (_machine, request) => {
                expect(request).toEqual(original!)
                return { nativeSessionId: 'native-child' }
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns', 'boundary')).type).toBe('success')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('does not complete an active child retry until native readiness is confirmed again', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async (...args) => {
                f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
                return { type: 'error', message: 'startup interrupted', childStarted: false }
            }
            expect((await f.engine.forkConversation(f.source.id, 'ns')).type).toBe('error')
            const child = f.engine.getSession(f.source.id)!.metadata!.codexArchivedFork!.childSessionId
            let completed = false
            const retry = f.engine.forkConversation(f.source.id, 'ns').then(result => { completed = true; return result })
            await new Promise(resolve => setTimeout(resolve, 10))
            expect(completed).toBe(false)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeDefined()
            f.engine.handleSessionReady({ sid: child, time: Date.now() })
            expect(await retry).toEqual({ type: 'success', sessionId: child })
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('accepts a late native-ready binding after an ambiguous spawn acknowledgement', async () => {
        const f = fixture()
        try {
            f.rpc.spawnSession = async (...args) => {
                setTimeout(() => {
                    f.engine.handleSessionAlive({ sid: args[12]!, time: Date.now(), mode: 'remote' })
                    f.engine.handleSessionReady({ sid: args[12]!, time: Date.now() })
                }, 10)
                return { type: 'error', message: 'spawn acknowledgement timed out' }
            }
            const result = await f.engine.forkConversation(f.source.id, 'ns')
            expect(result.type).toBe('success')
            expect(f.counts().forks).toBe(1)
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
        } finally { f.engine.stop() }
    })

    it('rejects wrong namespace and stale historical boundary before creating reservations', async () => {
        const f = fixture()
        try {
            expect((await f.engine.forkConversation(f.source.id, 'other')).type).toBe('error')
            expect((await f.engine.forkConversation(f.source.id, 'ns', 'missing')).type).toBe('error')
            expect(f.engine.getSession(f.source.id)?.metadata?.codexArchivedFork).toBeUndefined()
            expect(f.counts()).toEqual({ forks: 0, spawns: 0 })
        } finally { f.engine.stop() }
    })
})
