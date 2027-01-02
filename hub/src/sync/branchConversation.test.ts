import { mock, describe, expect, it } from 'bun:test'
import { BranchConversationRequestSchema, CreateOrLoadSessionRequestSchema, type BranchConversationRequest } from '@hapi/protocol/apiTypes'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import type { RpcGateway } from './rpcGateway'
import { mergeSessionMetadata } from '../store/sessions'

const request: BranchConversationRequest = {
    requestId: 'b428e5be-dc54-4edc-9903-59250c1b5c31', messageLocalId: 'second', boundary: 'before',
    agent: 'codex', model: 'target-model', workspace: 'worktree', instruction: 'Try the other implementation'
}
function fixture(flavor: 'claude' | 'pi' | 'opencode' = 'claude') {
    const store = new Store(':memory:')
    const io = { of: () => ({ to: () => ({ emit() {} }) }) }
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.getOrCreateMachine('machine', { host: 'test', platform: 'linux', happyCliVersion: 'test' }, null, 'default')
    engine.handleMachineAlive({ machineId: 'machine', time: Date.now() })
    const source = engine.getOrCreateSession('source', {
        path: '/tmp/work', host: 'test', machineId: 'machine', flavor,
        ...(flavor === 'claude' ? { claudeSessionId: 'private-native-id' } : flavor === 'pi' ? { piSessionId: 'pi-native-id' } : {})
    }, { controlledByUser: false }, 'default')
    engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: false, mode: 'remote' })
    for (const id of ['first', 'second']) {
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: id } }, id)
        store.messages.markMessagesInvoked(source.id, [id], Date.now())
    }
    const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    rpc.listCodexModelsForMachine = async () => ({ success: true, models: [{ id: 'target-model', displayName: 'Target', isDefault: true }] })
    return { store, engine, source, rpc }
}
describe('portable branch lifecycle', () => {
    it('branches a Cursor native worktree into Cursor with the Cursor catalog', async () => {
        const { engine, rpc } = fixture()
        const source = engine.getOrCreateSession('cursor-source', {
            path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'cursor',
            worktree: { basePath: '/tmp/work', branch: 'wt', name: 'wt', worktreePath: '/tmp/cursor-wt', cursorNative: true, createdAt: 1 }
        }, { controlledByUser: false }, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: false, mode: 'remote' })
        rpc.listCursorModelsForMachine = async () => ({ success: true, availableModels: [{ modelId: 'composer-2', name: 'Composer 2' }] })
        let spawned: unknown[] = []
        rpc.spawnSession = async (...args) => { spawned = args; return { type: 'success', sessionId: args[17]! } }
        try {
            const result = await engine.branchConversation(source.id, 'default', {
                ...request, messageLocalId: undefined, agent: 'cursor', model: 'composer-2', workspace: 'current'
            })
            expect(result.type).toBe('success')
            expect(spawned.slice(1, 4)).toEqual(['/tmp/cursor-wt', 'cursor', 'composer-2'])
        } finally { engine.stop() }
    })
    it('refuses a Cursor source whose record does not say who made the worktree', async () => {
        const { engine, rpc } = fixture()
        const source = engine.getOrCreateSession('old-cursor-source', {
            path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'cursor',
            worktree: { basePath: '/tmp/work', branch: 'wt', name: 'wt', worktreePath: '/tmp/wt', createdAt: 1 }
        }, { controlledByUser: false }, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: false, mode: 'remote' })
        const spawn = rpc.spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'unused' }))
        try {
            const result = await engine.branchConversation(source.id, 'default', { ...request, messageLocalId: undefined })
            expect(result).toEqual({ type: 'error', message: expect.stringContaining('which checkout') })
            expect(spawn).not.toHaveBeenCalled()
        } finally { engine.stop() }
    })
    it('never lets the runner recreate a missing source workspace for a current-directory branch', async () => {
        const { engine, rpc, source } = fixture()
        let spawned: unknown[] = []
        rpc.spawnSession = async (...args) => { spawned = args; return { type: 'success', sessionId: args[17]! } }
        try {
            const result = await engine.branchConversation(source.id, 'default', { ...request, messageLocalId: undefined, workspace: 'current' })
            expect(result.type).toBe('success')
            expect(spawned[19]).toBe(false)
        } finally { engine.stop() }
    })
    it('reports a deleted source workspace instead of a directory approval prompt', async () => {
        const { engine, source, rpc } = fixture()
        rpc.spawnSession = async () => ({ type: 'error', message: 'Directory creation requires approval: /tmp/work', code: 'directory_creation_required', childStarted: false })
        try {
            expect(await engine.branchConversation(source.id, 'default', request)).toEqual({ type: 'error', message: expect.stringMatching(/^Source workspace no longer exists: \//) })
        } finally { engine.stop() }
    })
    it('keeps the working subdirectory of a session in a linked worktree', async () => {
        const { engine, rpc } = fixture()
        const source = engine.getOrCreateSession('subdir-source', {
            path: '/tmp/wt/packages/app', host: 'test', machineId: 'machine', flavor: 'codex',
            worktree: { basePath: '/tmp/work', branch: 'wt', name: 'wt', worktreePath: '/tmp/wt', createdAt: 1 }
        }, { controlledByUser: false }, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: false, mode: 'remote' })
        let spawned: unknown[] = []
        rpc.spawnSession = async (...args) => { spawned = args; return { type: 'success', sessionId: args[17]! } }
        try {
            const result = await engine.branchConversation(source.id, 'default', {
                ...request, messageLocalId: undefined, workspace: 'current'
            })
            expect(result.type).toBe('success')
            expect(spawned[1]).toBe('/tmp/wt/packages/app')
        } finally { engine.stop() }
    })
    it('accepts one stored or local boundary identifier, but not both', () => {
        expect(BranchConversationRequestSchema.safeParse({ ...request, messageLocalId: undefined, messageId: 'stored' }).success).toBe(true)
        expect(BranchConversationRequestSchema.safeParse({ ...request, messageId: 'stored' }).success).toBe(false)
        expect(BranchConversationRequestSchema.safeParse({ ...request, worktreeName: '--yolo' }).success).toBe(false)
        expect(BranchConversationRequestSchema.safeParse({ ...request, worktreeName: 'a&calc' }).success).toBe(false)
        expect(BranchConversationRequestSchema.safeParse({ ...request, worktreeName: 'feature-1.x' }).success).toBe(true)
    })
    it('branches from a stored terminal message and retains its boundary provenance', async () => {
        const { store, engine, source, rpc } = fixture()
        const terminal = store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'Terminal prompt' } })
        store.messages.addMessage(source.id, { role: 'agent', content: { type: 'codex', data: { type: 'message', message: 'Terminal reply' } } })
        rpc.spawnSession = async (...args) => ({ type: 'success', sessionId: args[17]! })
        const options = { ...request, messageLocalId: undefined, messageId: terminal.id, boundary: 'after' as const }
        try {
            const result = await engine.branchConversation(source.id, 'default', options)
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            expect(engine.getSession(result.sessionId)?.metadata?.conversationBranch?.messageId).toBe(terminal.id)
            const prompt = JSON.stringify(store.messages.getAllMessages(result.sessionId))
            expect(prompt).toContain('Terminal prompt')
            expect(prompt).toContain('Terminal reply')
            expect(await engine.branchConversation(source.id, 'default', options)).toEqual(result)
        } finally { engine.stop() }
    })
    it('preallocates a fresh target, persists reference before spawn, and submits once', async () => {
        const { store, engine, source, rpc } = fixture()
        let calls = 0
        rpc.spawnSession = async (...args) => {
            calls++
            expect(args[2]).toBe('codex')
            expect(args[3]).toBe('target-model')
            expect(args[6]).toBe('worktree')
            expect(args[8]).toBeUndefined() // never resume the source native id
            expect(args[12]).toBeUndefined() // fresh, never reopen
            const childId = args[17]!
            // Exercise the same UUID/adopt contract used by bootstrapSession;
            // an arbitrary hash would be ignored and mint an unrelated row.
            const metadata = { path: '/tmp/worktree', host: 'test', machineId: 'machine', flavor: 'codex', codexSessionId: 'target-native' }
            expect(CreateOrLoadSessionRequestSchema.safeParse({ id: childId, adopt: true, tag: 'cli-tag', metadata }).success).toBe(true)
            const adopted = engine.adoptPreallocatedSession(childId, 'cli-tag', metadata, {}, 'default', 'target-model')
            expect(adopted.id).toBe(childId)
            expect(adopted.metadata?.conversationBranch?.sourceSessionId).toBe(source.id)
            const initial = store.messages.getAllMessages(childId)
            expect(initial).toHaveLength(1)
            expect(initial[0].scheduledAt).not.toBeNull()
            expect(JSON.stringify(initial)).not.toContain('private-native-id')
            expect(engine.getSession(childId)?.metadata?.forkedFrom).toBe(source.id)
            return { type: 'success', sessionId: childId }
        }
        try {
            const result = await engine.branchConversation(source.id, 'default', request)
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            expect(result.warning).toBeUndefined()
            expect(engine.getSession(result.sessionId)?.metadata?.conversationBranch?.state).toBe('started')
            expect(await engine.branchConversation(source.id, 'default', request)).toEqual(result)
            expect(calls).toBe(1)
            expect(store.messages.getAllMessages(result.sessionId)).toHaveLength(1)
            expect(store.messages.getAllMessages(source.id)).toHaveLength(2)
            expect(await engine.branchConversation(source.id, 'default', { ...request, instruction: 'Different' })).toMatchObject({ type: 'error' })
        } finally { engine.stop() }
    })
    it('keeps ambiguous children and never respawns an idempotent retry', async () => {
        const { store, engine, source, rpc } = fixture()
        let calls = 0
        rpc.spawnSession = async () => { calls++; throw new Error('RPC timeout') }
        try {
            const result = await engine.branchConversation(source.id, 'default', request)
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            expect(result.warning).toContain('uncertain')
            expect(store.messages.getAllMessages(result.sessionId)).toHaveLength(1)
            expect((await engine.branchConversation(source.id, 'default', request)).type).toBe('success')
            expect(calls).toBe(1)
        } finally { engine.stop() }
    })
    it('can branch an inactive source and recovers the same child after hub restart', async () => {
        const { store, engine, source, rpc } = fixture()
        engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'completed' })
        rpc.spawnSession = async (...args) => ({ type: 'success', sessionId: args[17]! })
        const result = await engine.branchConversation(source.id, 'default', request)
        engine.stop()
        expect(result.type).toBe('success')
        const restarted = new SyncEngine(store, { of: () => ({ to: () => ({ emit() {} }) }) } as never,
            new RpcRegistry(), { broadcast() {} } as never)
        try {
            // No machine RPC registrations after restart; recovery must use the
            // durable child rather than re-validating models or re-spawning.
            expect(await restarted.branchConversation(source.id, 'default', request)).toEqual(result)
        } finally { restarted.stop() }
    })

    it('rejects busy, unauthorized, stale and unavailable model requests before spawn', async () => {
        const { engine, source, rpc } = fixture()
        let calls = 0
        rpc.spawnSession = async () => { calls++; return { type: 'error', message: 'unexpected' } }
        try {
            expect((await engine.branchConversation(source.id, 'other', request)).type).toBe('error')
            expect((await engine.branchConversation(source.id, 'default', { ...request, model: 'unknown' })).type).toBe('error')
            expect((await engine.branchConversation(source.id, 'default', { ...request, messageLocalId: 'missing' })).type).toBe('error')
            engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: true, mode: 'remote' })
            expect(await engine.branchConversation(source.id, 'default', request)).toEqual({ type: 'error', message: 'Session is busy' })
            expect(calls).toBe(0)
        } finally { engine.stop() }
    })
    it('rechecks the source after asynchronous model discovery and serializes history actions', async () => {
        const { engine, source, rpc } = fixture()
        let release!: () => void
        let spawned = false
        rpc.listCodexModelsForMachine = async () => {
            await new Promise<void>(resolve => { release = resolve })
            return { success: true, models: [{ id: 'target-model', displayName: 'Target', isDefault: true }] }
        }
        rpc.spawnSession = async () => { spawned = true; throw new Error('unexpected') }
        try {
            const pending = engine.branchConversation(source.id, 'default', request)
            expect(await engine.branchConversation(source.id, 'default', request)).toEqual({
                type: 'error', message: 'Conversation history action already in progress'
            })
            engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: true, mode: 'remote' })
            release()
            expect(await pending).toEqual({ type: 'error', message: 'Session is busy' })
            expect(spawned).toBe(false)
        } finally { engine.stop() }
    })

    it('cleans up only when runner confirms no child was started', async () => {
        const { engine, source, rpc } = fixture()
        let childId: string | undefined
        rpc.spawnSession = async (...args) => { childId = args[17]; return { type: 'error', message: 'outside roots', childStarted: false } }
        try {
            expect(await engine.branchConversation(source.id, 'default', request)).toEqual({ type: 'error', message: 'outside roots' })
            expect(engine.getSession(childId!)).toBeUndefined()
        } finally { engine.stop() }
    })
    it('branches a live Pi source and carries its visible turns and tool observations into the child reference', async () => {
        const { store, engine, source, rpc } = fixture('pi')
        // Live Pi agent rows reach the hub in the codex payload envelope
        // (cli/src/agent/messageConverter.ts), exactly like native Codex.
        for (const data of [
            { type: 'message', message: 'Pi replied' },
            { type: 'reasoning', message: 'PRIVATE_THINKING' },
            { type: 'tool-call', name: 'bash', callId: 'call-1', input: { command: 'ls' }, status: 'completed' },
            { type: 'tool-call-result', callId: 'call-1', output: 'README.md', is_error: false }
        ]) {
            store.messages.addMessage(source.id, { role: 'agent', content: { type: 'codex', data } })
        }
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'Follow-up' } }, 'pi-followup')
        store.messages.markMessagesInvoked(source.id, ['pi-followup'], Date.now())
        rpc.spawnSession = async (...args) => ({ type: 'success', sessionId: args[17]! })
        try {
            const result = await engine.branchConversation(source.id, 'default', { ...request, messageLocalId: 'pi-followup' })
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            const reference = JSON.stringify(store.messages.getAllMessages(result.sessionId))
            expect(reference).toContain('Pi replied')
            expect(reference).toContain('bash')
            expect(reference).toContain('README.md')
            expect(reference).not.toContain('PRIVATE_THINKING')
            expect(reference).not.toContain('Follow-up')
        } finally { engine.stop() }
    })
    it('lets non-Pi sources discuss the imported-Pi image marker as ordinary text', async () => {
        const { store, engine, source, rpc } = fixture('claude')
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'The importer writes [Image attachment: image/png] into history' } })
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'Follow-up' } }, 'marker-followup')
        store.messages.markMessagesInvoked(source.id, ['marker-followup'], Date.now())
        rpc.spawnSession = async (...args) => ({ type: 'success', sessionId: args[17]! })
        try {
            const result = await engine.branchConversation(source.id, 'default', { ...request, messageLocalId: 'marker-followup' })
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            expect(JSON.stringify(store.messages.getAllMessages(result.sessionId))).toContain('[Image attachment: image/png]')
        } finally { engine.stop() }
    })
    it('rejects unsupported source flavors with a flavor-agnostic error', async () => {
        const { engine, source, rpc } = fixture('opencode')
        rpc.spawnSession = async () => { throw new Error('unexpected spawn') }
        try {
            expect(await engine.branchConversation(source.id, 'default', request)).toEqual({
                type: 'error', message: "This session's agent cannot be a portable branch source"
            })
        } finally { engine.stop() }
    })
    it('preserves provenance across sparse and stale CLI metadata updates', () => {
        const branch = { requestFingerprint: 'fp', state: 'started' }
        const prior = { path: '/tmp/work', forkedFrom: 'source', conversationBranch: branch }
        expect(mergeSessionMetadata(prior, { path: '/tmp/work' })).toMatchObject(prior)
        expect(mergeSessionMetadata(prior, { conversationBranch: { ...branch, state: 'launching' } })).toMatchObject({ conversationBranch: branch })
    })
})
