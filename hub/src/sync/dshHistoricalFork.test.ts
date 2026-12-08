import { describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { AGENT_MESSAGE_PAYLOAD_TYPE, MACHINE_CAPABILITIES } from '@hapi/protocol'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { RpcGateway } from './rpcGateway'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import { SyncEngine } from './syncEngine'

function fixture({ active = true, supported = true } = {}) {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.getOrCreateMachine('machine', {
        host: 'test', platform: 'darwin', happyCliVersion: '1',
        capabilities: supported ? [MACHINE_CAPABILITIES.DshHistoricalFork] : []
    }, null, 'default')
    engine.handleMachineAlive({ machineId: 'machine', time: Date.now() })
    const nativeId = randomUUID()
    const source = engine.getOrCreateSession('source', {
        path: '/tmp/project', host: 'test', machineId: 'machine', dshSessionId: nativeId, flavor: 'dsh',
        ...(active ? {} : { lifecycleState: 'archived' })
    }, { controlledByUser: false }, 'default')
    if (active) engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: false, mode: 'remote' })
    for (const index of [1, 2]) {
        store.messages.addMessage(source.id, {
            role: 'user', content: { type: 'text', text: `prompt ${index}` }, meta: { sentFrom: 'webapp' }
        }, `u${index}`)
        store.messages.markMessagesInvoked(source.id, [`u${index}`], Date.now())
        store.messages.addMessage(source.id, {
            role: 'agent', content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message: `answer ${index}` } },
            meta: { sentFrom: 'cli' }
        }, `a${index}`)
        store.messages.markMessagesInvoked(source.id, [`a${index}`], Date.now())
    }
    const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    return { store, engine, source, rpc, nativeId }
}

describe('DSH native historical fork', () => {
    it.each([true, false])('forks a verified prefix without touching its source (active=%s)', async (active) => {
        const { store, engine, source, rpc, nativeId } = fixture({ active })
        const childNative = `session-${randomUUID()}`
        const sourceRows = store.messages.getAllMessages(source.id)
        const sourceMetadata = store.sessions.getSession(source.id)?.metadata
        let spawns = 0
        let previews = 0
        let confirmations = 0
        rpc.dshHistoricalFork = async (machine, namespace, request) => {
            expect([machine, namespace, request.directory, request.nativeSessionId]).toEqual(['machine', 'default', '/tmp/project', nativeId])
            expect(request.keptTurnCount).toBe(1)
            expect(request.turns).toHaveLength(2)
            if (request.action === 'preview') {
                previews++
                return { type: 'preview', endSeq: 15 }
            }
            confirmations++
            expect(request.expectedEndSeq).toBe(15)
            return { type: 'fork', nativeSessionId: childNative, operationId: request.operationId, endSeq: 15 }
        }
        rpc.spawnSession = async (...args) => {
            spawns++
            const id = args[12]!
            expect(args.slice(0, 3)).toEqual(['machine', '/tmp/project', 'dsh'])
            expect(args[8]).toBe(childNative)
            expect(args[19]).toBe('default')
            const child = engine.getSession(id)!
            expect(child.metadata?.dshSessionId).toBeUndefined()
            expect(child.metadata?.dshForkPending).toBe(childNative)
            await expect(engine.sendMessage(id, { text: 'too early' })).rejects.toThrow('Conversation history action')
            store.sessions.updateSessionMetadata(id, {
                ...child.metadata, dshSessionId: childNative,
                dshConfirmedNativeId: { machineId: 'machine', sessionId: childNative }
            }, child.metadataVersion, 'default')
            engine.handleSessionAlive({ sid: id, time: Date.now(), mode: 'remote', thinking: false })
            engine.handleSessionReady({ sid: id, time: Date.now() })
            return { type: 'success', sessionId: id }
        }
        const preview = await engine.forkPreview(source.id, 'default', 'message', 'u2')
        expect(preview.type).toBe('success')
        if (preview.type !== 'success') throw new Error(preview.message)
        expect(preview.preview.keptTail.map(row => row.localId)).toEqual(['u1', 'a1'])
        expect(preview.preview.excluded.map(row => row.localId)).toEqual(['u2'])
        expect(preview.preview.boundary.sourceActive).toBe(active)
        const fork = await engine.forkConversation(source.id, 'default', 'u2', false, preview.preview.boundary)
        expect(fork.type).toBe('success')
        if (fork.type !== 'success') throw new Error(fork.message)
        expect(fork.sessionId).not.toBe(source.id)
        expect(store.sessions.getSession(fork.sessionId)?.metadata).toMatchObject({ forkedFrom: source.id, dshSessionId: childNative })
        expect(store.messages.getAllMessages(fork.sessionId).map(row => row.localId)).toEqual(['u1', 'a1'])
        expect(store.messages.getAllMessages(source.id)).toEqual(sourceRows)
        expect(store.sessions.getSession(source.id)?.metadata).toEqual(sourceMetadata)
        expect(await engine.forkConversation(source.id, 'default', 'u2', false, preview.preview.boundary)).toEqual(fork)
        expect([previews, confirmations, spawns]).toEqual([1, 2, 1])
    })

    it('fails closed for a foreign namespace, a legacy runner, and an unverified confirm', async () => {
        const { source, engine, rpc } = fixture({ supported: false })
        rpc.dshHistoricalFork = async () => { throw new Error('unexpected runner call') }
        expect(await engine.forkPreview(source.id, 'another', 'message', 'u2')).toMatchObject({ type: 'error' })
        expect(await engine.forkPreview(source.id, 'default', 'message', 'u2')).toMatchObject({ type: 'error', message: expect.stringContaining('source runner') })
        expect(await engine.forkConversation(source.id, 'default', 'u2')).toMatchObject({ type: 'error', message: expect.stringContaining('Preview') })
    })

    it('does not accept a ready event for an empty or different native session', async () => {
        const { store, engine, source, rpc } = fixture()
        const childNative = `session-${randomUUID()}`
        let startedId: string | undefined
        let stoppedId: string | undefined
        rpc.dshHistoricalFork = async (_machine, _namespace, request) => request.action === 'preview'
            ? { type: 'preview', endSeq: 15 }
            : { type: 'fork', nativeSessionId: childNative, operationId: request.operationId, endSeq: 15 }
        rpc.spawnSession = async (...args) => {
            const id = args[12]!
            startedId = id
            const child = engine.getSession(id)!
            store.sessions.updateSessionMetadata(id, { ...child.metadata, dshSessionId: randomUUID() }, child.metadataVersion, 'default')
            engine.handleSessionAlive({ sid: id, time: Date.now(), mode: 'remote', thinking: false })
            engine.handleSessionReady({ sid: id, time: Date.now() })
            return { type: 'success', sessionId: id }
        }
        rpc.stopRunnerSession = async (_machineId, childId) => { stoppedId = childId; return 'stopped' as never }
        const preview = await engine.forkPreview(source.id, 'default', 'message', 'u2')
        if (preview.type !== 'success') throw new Error(preview.message)
        expect(await engine.forkConversation(source.id, 'default', 'u2', false, preview.preview.boundary)).toMatchObject({
            type: 'error', message: expect.stringContaining('could not load the exact native session')
        })
        expect(stoppedId).toBe(startedId)
        expect(store.sessions.getSession(startedId!)).toBeNull()
        expect(store.messages.getAllMessages(source.id)).toHaveLength(4)
    })

    it('keeps a ready child fenced on a lost spawn ACK, then reconciles the same native receipt', async () => {
        const { store, engine, source, rpc } = fixture()
        const childNative = `session-${randomUUID()}`
        let childId: string | undefined
        let spawns = 0
        rpc.dshHistoricalFork = async (_machine, _namespace, request) => request.action === 'preview'
            ? { type: 'preview', endSeq: 15 }
            : { type: 'fork', nativeSessionId: childNative, operationId: request.operationId, endSeq: 15 }
        rpc.spawnSession = async (...args) => {
            spawns++
            childId = args[12]!
            const child = engine.getSession(childId)!
            store.sessions.updateSessionMetadata(childId, {
                ...child.metadata, dshSessionId: childNative,
                dshConfirmedNativeId: { machineId: 'machine', sessionId: childNative }
            }, child.metadataVersion, 'default')
            engine.handleSessionAlive({ sid: childId, time: Date.now(), mode: 'remote', thinking: false })
            engine.handleSessionReady({ sid: childId, time: Date.now() })
            throw new Error('spawn reply lost')
        }
        rpc.stopRunnerSession = async (_machineId, id, options) => {
            expect(options?.namespace).toBe('default')
            expect(engine.getSession(id)?.metadata?.dshForkPending).toBe(childNative)
            await expect(engine.sendMessage(id, { text: 'not yet' })).rejects.toThrow('Conversation history action')
            return 'unknown'
        }
        const preview = await engine.forkPreview(source.id, 'default', 'message', 'u2')
        if (preview.type !== 'success') throw new Error(preview.message)
        expect(await engine.forkConversation(source.id, 'default', 'u2', false, preview.preview.boundary)).toMatchObject({ type: 'error' })
        expect(engine.getSession(childId!)?.metadata?.dshForkPending).toBe(childNative)
        expect(await engine.forkConversation(source.id, 'default', 'u2', false, preview.preview.boundary)).toEqual({ type: 'success', sessionId: childId! })
        expect(engine.getSession(childId!)?.metadata?.dshForkPending).toBeUndefined()
        expect(spawns).toBe(1)
    })

    it('does not send DSH proof, child spawn, or child cleanup to another namespace', async () => {
        const registry = new RpcRegistry()
        const delivered: string[] = []
        const socket = {
            id: 'runner-socket',
            data: { namespace: 'foreign' },
            timeout: () => ({ emitWithAck: async (_event: string, request: { method: string }) => {
                delivered.push(request.method)
                return JSON.stringify({ type: 'preview', endSeq: 42 })
            } })
        }
        const sockets = new Map([[socket.id, socket]])
        const gateway = new RpcGateway({ of: () => ({ sockets }) } as never, registry)
        for (const method of [RPC_METHODS.DshHistoricalFork, RPC_METHODS.SpawnHappySession, RPC_METHODS.StopSession]) {
            registry.register(socket as never, `machine:${method}`)
        }
        const proof = { action: 'preview' as const, nativeSessionId: randomUUID(), directory: '/tmp/project', turns: [], keptTurnCount: 1 }
        await expect(gateway.dshHistoricalFork('machine', 'owner', proof)).rejects.toThrow()
        expect(await gateway.spawnSession('machine', '/tmp/project', 'dsh', undefined, undefined, undefined,
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            undefined, undefined, undefined, undefined, 'owner')).toMatchObject({ type: 'error' })
        await expect(gateway.stopRunnerSession('machine', 'child', { namespace: 'owner' })).rejects.toThrow()
        expect(delivered).toEqual([])
        socket.data.namespace = 'owner'
        expect(await gateway.dshHistoricalFork('machine', 'owner', proof)).toEqual({ type: 'preview', endSeq: 42 })
        expect(delivered).toEqual([`machine:${RPC_METHODS.DshHistoricalFork}`])
    })

    it('rejects a changed DSH boundary before creating the child', async () => {
        const { source, engine, rpc } = fixture()
        rpc.spawnSession = async () => { throw new Error('unexpected spawn') }
        rpc.dshHistoricalFork = async (_machine, _namespace, request) => request.action === 'preview'
            ? { type: 'preview', endSeq: 15 } : { type: 'error', code: 'boundary_moved' }
        const preview = await engine.forkPreview(source.id, 'default', 'message', 'u2')
        if (preview.type !== 'success') throw new Error(preview.message)
        expect(await engine.forkConversation(source.id, 'default', 'u2', false, preview.preview.boundary)).toMatchObject({
            type: 'error', code: 'boundary_moved'
        })
    })
})
