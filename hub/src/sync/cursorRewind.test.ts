import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

describe('Cursor rewind recovery', () => {
    it('applies a persisted cursorRewind cut on hub startup, once', () => {
        const store = new Store(':memory:')
        const engine1 = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const session = engine1.getOrCreateSession('cursor-rewind', {
            path: '/tmp/project', host: 'localhost', flavor: 'cursor', cursorSessionId: 'copy', cursorSessionProtocol: 'acp',
            cursorRewind: { truncateFromLocalId: 'local-t2' }
        }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: 'one' }, 'local-t1')
        store.messages.addMessage(session.id, { role: 'user', content: 'two' }, 'local-t2')
        store.messages.markMessagesInvoked(session.id, ['local-t1', 'local-t2'], Date.now())
        engine1.stop()

        const engine2 = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            expect(store.messages.getAllMessages(session.id).map((m) => m.localId)).toEqual(['local-t1'])
            store.messages.addMessage(session.id, { role: 'user', content: 'after' }, 'local-t3')
            engine2.stop()
            new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never).stop()
            expect(store.messages.getAllMessages(session.id).map((m) => m.localId)).toEqual(['local-t1', 'local-t3'])
        } finally {
            engine2.stop()
        }
    })
})
