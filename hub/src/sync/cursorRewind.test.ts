import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

function engine(store: Store) {
    return new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
}

describe('Cursor rewind recovery', () => {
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
