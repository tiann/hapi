import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'

describe('ready events and peer receipts', () => {
    it("settles receipts from a ready event, except Pi's (Pi receipts settle from thinking)", () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store,
            { of: () => ({ to: () => ({ emit() {} }) }) } as never,
            new RpcRegistry(), { broadcast() {} } as never)
        const markers: string[] = []
        ;(engine as unknown as { receiptService: unknown }).receiptService = {
            onTurnEndMarker: (id: string) => markers.push(id),
            dispose() {},
        }
        try {
            for (const flavor of ['pi', 'claude']) {
                const session = engine.getOrCreateSession(`ready-${flavor}`, { path: '/p', host: 'h', flavor }, null, 'default')
                const ready = store.messages.addMessage(session.id, { role: 'agent', content: { type: 'event', data: { type: 'ready' } } })
                engine.handleRealtimeEvent({ type: 'message-received', sessionId: session.id, message: ready })
            }
            expect(markers).toEqual([engine.getSession(markers[0]!)!.id])
            expect(engine.getSession(markers[0]!)?.metadata?.flavor).toBe('claude')
        } finally {
            engine.stop()
            store.close()
        }
    })
})
