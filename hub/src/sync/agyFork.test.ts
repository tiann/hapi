import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

describe('agy native fork child', () => {
    // agy starts a new conversation when it cannot resume one, so a child
    // counts only once it is ready on the forked id.
    async function fork(childAgySessionId: string, opts: { messageLocalId?: string; addRowDuringFork?: boolean } = {}) {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const source = engine.getOrCreateSession('agy-fork-source', {
            path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'agy', agySessionId: 'agy-source',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } },
            conversationHistoryPoints: { m2: true, m3: true },
            conversationHistoryIndexes: { m2: 2, m3: 5 }
        }, null, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote' })
        for (const localId of ['m1', 'm2', 'm3']) {
            store.messages.addMessage(source.id, { role: 'user', content: localId }, localId)
            store.messages.markMessagesInvoked(source.id, [localId], Date.now())
        }
        const rpc = (engine as any).rpcGateway
        rpc.forkConversation = async () => {
            if (opts.addRowDuringFork) {
                // An agent row: agy can publish output on its own between its
                // native copy and the RPC answer.
                store.messages.addMessage(source.id, { role: 'agent', content: 'late row' }, 'm4')
                store.messages.markMessagesInvoked(source.id, ['m4'], Date.now())
            }
            return { nativeSessionId: 'agy-child' }
        }
        let atSpawn: Record<string, unknown> = {}
        rpc.spawnSession = async (...args: unknown[]) => {
            const childId = args[12] as string
            const child = store.sessions.getSession(childId)!
            atSpawn = { ...(child.metadata as Record<string, unknown>), resume: args[8] }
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
            return { result, atSpawn, rows, children }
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
})
