import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

function engine(store: Store) {
    return new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
}

describe('Cursor fork and rewind', () => {
    it('applies a persisted cursorRewind cut on hub startup, once', () => {
        const store = new Store(':memory:')
        const first = engine(store)
        const session = first.getOrCreateSession('cursor-rewind', {
            path: '/tmp/project', host: 'localhost', flavor: 'cursor', cursorSessionId: 'copy',
            cursorSessionProtocol: 'acp', cursorRewind: { truncateFromLocalId: 'local-t2' }
        }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: 'one' }, 'local-t1')
        store.messages.addMessage(session.id, { role: 'user', content: 'two' }, 'local-t2')
        store.messages.markMessagesInvoked(session.id, ['local-t1', 'local-t2'], Date.now())
        first.stop()

        const second = engine(store)
        try {
            expect(store.messages.getAllMessages(session.id).map((m) => m.localId)).toEqual(['local-t1'])
            store.messages.addMessage(session.id, { role: 'user', content: 'after' }, 'local-t3')
            second.stop()
            engine(store).stop()
            expect(store.messages.getAllMessages(session.id).map((m) => m.localId)).toEqual(['local-t1', 'local-t3'])
        } finally {
            second.stop()
        }
    })

    it('starts a fork child on the copied ACP chat and waits until it is ready', async () => {
        const store = new Store(':memory:')
        const sync = engine(store)
        try {
            const source = sync.getOrCreateSession('cursor-fork', {
                path: '/tmp/project', host: 'localhost', machineId: 'machine-1', flavor: 'cursor',
                cursorSessionId: 'original', cursorSessionProtocol: 'acp',
                capabilities: { conversationHistory: { forkCurrent: true } }
            }, null, 'default')
            sync.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote' })
            const waits: unknown[][] = []
            const internals = sync as any
            internals.rpcGateway.forkConversation = async () => ({ nativeSessionId: 'copy' })
            internals.rpcGateway.spawnSession = async (...args: unknown[]) => ({ type: 'success', sessionId: args[12] })
            internals.waitForExactNativeForkBound = async (...args: unknown[]) => { waits.push(args); return true }

            const result = await sync.forkConversation(source.id, 'default')
            if (result.type !== 'success') throw new Error(JSON.stringify(result))
            expect(store.sessions.getSession(result.sessionId)?.metadata)
                .toMatchObject({ cursorSessionId: 'copy', cursorSessionProtocol: 'acp' })
            expect(waits).toEqual([[result.sessionId, 'copy', 'cursorSessionId', true]])
        } finally {
            sync.stop()
        }
    })

    it('applies the persisted cut when the rewind RPC reply is lost', async () => {
        const store = new Store(':memory:')
        const sync = engine(store)
        try {
            const session = sync.getOrCreateSession('cursor-rewind-lost', {
                path: '/tmp/project', host: 'localhost', flavor: 'cursor', cursorSessionId: 'original',
                cursorSessionProtocol: 'acp',
                capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true, rewindToMessage: true } },
                conversationHistoryPoints: { 'local-t2': true }
            }, null, 'default')
            sync.handleSessionAlive({ sid: session.id, time: Date.now(), mode: 'remote' })
            store.messages.addMessage(session.id, { role: 'user', content: 'one' }, 'local-t1')
            store.messages.addMessage(session.id, { role: 'user', content: 'two' }, 'local-t2')
            store.messages.markMessagesInvoked(session.id, ['local-t1', 'local-t2'], Date.now())
            ;(sync as any).rpcGateway.rewindConversation = async () => {
                const stored = store.sessions.getSession(session.id) as { metadataVersion: number; metadata: Record<string, unknown> }
                store.sessions.updateSessionMetadata(session.id, {
                    ...stored.metadata, cursorSessionId: 'copy', cursorRewind: { truncateFromLocalId: 'local-t2' }
                }, stored.metadataVersion, 'default')
                throw new Error('RPC timed out')
            }
            expect(await sync.rewindConversation(session.id, 'default', 'local-t2')).toEqual({ type: 'success' })
            expect(store.messages.getAllMessages(session.id).map((m) => m.localId)).toEqual(['local-t1'])
        } finally {
            sync.stop()
        }
    })
})
