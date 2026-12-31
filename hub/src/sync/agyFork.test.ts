import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import type { PermissionMode } from '@hapi/protocol/types'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

describe('agy native fork child', () => {
    function toolCallContent(callId: string, fields: { input?: unknown; status?: string } = {}): unknown {
        return {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'tool-call',
                    callId,
                    name: 'Bash',
                    ...(fields.input !== undefined ? { input: fields.input } : {}),
                    ...(fields.status !== undefined ? { status: fields.status } : {})
                }
            }
        }
    }

    // agy starts a new conversation when it cannot resume one, so a child
    // counts only once it is ready on the forked id.
    async function fork(childAgySessionId: string, opts: {
        messageLocalId?: string
        addRowDuringFork?: boolean
        updateToolCallDuringFork?: boolean
        addQueuedDuringFork?: boolean
        permissionMode?: PermissionMode
    } = {}) {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const source = engine.getOrCreateSession('agy-fork-source', {
            path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'agy', agySessionId: 'agy-source',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } },
            conversationHistoryPoints: { m2: true, m3: true },
            conversationHistoryIndexes: { m2: 2, m3: 5 }
        }, null, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote', permissionMode: opts.permissionMode })
        for (const localId of ['m1', 'm2', 'm3']) {
            store.messages.addMessage(source.id, { role: 'user', content: localId }, localId)
            store.messages.markMessagesInvoked(source.id, [localId], Date.now())
        }
        if (opts.updateToolCallDuringFork) {
            store.messages.addMessage(source.id, toolCallContent('call-1', { status: 'in_progress' }), 'call-1')
            store.messages.markMessagesInvoked(source.id, ['call-1'], Date.now())
        }
        const rpc = (engine as any).rpcGateway
        rpc.forkConversation = async () => {
            if (opts.addRowDuringFork) {
                // An agent row: agy can publish output on its own between its
                // native copy and the RPC answer.
                store.messages.addMessage(source.id, { role: 'agent', content: 'late row' }, 'm4')
                store.messages.markMessagesInvoked(source.id, ['m4'], Date.now())
            }
            if (opts.updateToolCallDuringFork) {
                // An in-place tool-call update: the row's content changes
                // without a new seq.
                store.messages.upsertToolCallMessage(source.id, toolCallContent('call-1', { status: 'completed' }), 'call-1')
            }
            if (opts.addQueuedDuringFork) {
                // A queued row is not part of the native history being copied.
                store.messages.addMessage(source.id, { role: 'user', content: 'queued only' }, 'm-queued')
            }
            return { nativeSessionId: 'agy-child' }
        }
        let atSpawn: Record<string, unknown> = {}
        rpc.spawnSession = async (...args: unknown[]) => {
            const childId = args[12] as string
            const child = store.sessions.getSession(childId)!
            atSpawn = { ...(child.metadata as Record<string, unknown>), resume: args[8], permissionMode: args[10] }
            store.sessions.updateSessionMetadata(
                childId,
                { ...(child.metadata as Record<string, unknown>), agySessionId: childAgySessionId },
                child.metadataVersion,
                'default'
            )
            engine.handleSessionReady({ sid: childId, time: Date.now() })
            return { type: 'success', sessionId: childId }
        }
        rpc.stopRunnerSession = async () => 'already_gone'
        try {
            const result = await engine.forkConversation(source.id, 'default', opts.messageLocalId)
            const rows = result.type === 'success' ? store.messages.getAllMessages(result.sessionId).map((row) => row.localId) : null
            const children = store.sessions.getSessions()
                .filter((row) => (row.metadata as Record<string, unknown> | null)?.forkedFrom === source.id)
            return { result, atSpawn, rows, children, sourceMode: engine.getSession(source.id)?.permissionMode }
        } finally {
            engine.stop()
        }
    }

    it('starts the child on the forked conversation with the history before the message', async () => {
        const { result, atSpawn, rows } = await fork('agy-child', { messageLocalId: 'm3' })
        expect(result.type).toBe('success')
        expect(atSpawn).toMatchObject({ agySessionId: 'agy-child', resume: 'agy-child', conversationHistoryIndexes: { m2: 2 } })
        expect(rows).toEqual(['m1', 'm2'])
    })

    // Only a running agy can offer Auto, so the runner rejects it at launch.
    it.each([
        ['auto', 'request-review'],
        ['plan', 'plan']
    ] as const)('starts the child of a source in %s mode in %s', async (permissionMode, launched) => {
        const { result, atSpawn, sourceMode } = await fork('agy-child', { permissionMode })
        expect(result.type).toBe('success')
        expect(atSpawn.permissionMode).toBe(launched)
        expect(sourceMode).toBe(permissionMode)
    })

    it('fails when the child started a new conversation instead', async () => {
        const { result } = await fork('agy-unrelated', { messageLocalId: 'm3' })
        expect(result).toEqual({ type: 'error', message: 'Antigravity fork could not load the forked native session' })
    })

    it('copies the full transcript on a latest-turn fork', async () => {
        const { result, rows } = await fork('agy-child')
        expect(result.type).toBe('success')
        expect(rows).toEqual(['m1', 'm2', 'm3'])
    })

    it('refuses a latest-turn fork when rows appear while agy copies', async () => {
        const { result, children } = await fork('agy-child', { addRowDuringFork: true })
        expect(result).toEqual({ type: 'error', message: 'Session is busy' })
        expect(children).toEqual([])
    })

    it('still forks before a chosen message when rows appear during the copy', async () => {
        const { result, rows } = await fork('agy-child', { messageLocalId: 'm3', addRowDuringFork: true })
        expect(result.type).toBe('success')
        expect(rows).toEqual(['m1', 'm2'])
    })

    it('refuses a latest-turn fork when an existing tool-call row is edited during the copy', async () => {
        const { result, children } = await fork('agy-child', { updateToolCallDuringFork: true })
        expect(result).toEqual({ type: 'error', message: 'Session is busy' })
        expect(children).toEqual([])
    })

    it('keeps forking when only a queued row appears during the copy', async () => {
        const { result, rows } = await fork('agy-child', { addQueuedDuringFork: true })
        expect(result.type).toBe('success')
        expect(rows).toEqual(['m1', 'm2', 'm3'])
    })
})
