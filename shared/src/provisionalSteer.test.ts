import { describe, expect, it } from 'bun:test'
import { DecryptedMessageSchema, SyncEventSchema } from './schemas'

describe('provisional steer placement protocol', () => {
    it('requires a placement time on a provisional sync event', () => {
        expect(SyncEventSchema.parse({
            type: 'messages-provisional',
            sessionId: 'session-1',
            localIds: ['steer-1'],
            placedAt: 1_234
        })).toMatchObject({ type: 'messages-provisional', placedAt: 1_234 })

        expect(SyncEventSchema.safeParse({
            type: 'messages-provisional',
            sessionId: 'session-1',
            localIds: ['steer-1']
        }).success).toBe(false)
    })

    it('carries a live placement mark on a decrypted message', () => {
        const parsed = DecryptedMessageSchema.parse({
            id: 'message-1',
            seq: 1,
            localId: 'steer-1',
            content: { role: 'user', content: { type: 'text', text: 'fix it' } },
            createdAt: 1_000,
            invokedAt: null,
            placedAt: 1_234
        })

        expect(parsed.placedAt).toBe(1_234)
        expect(parsed.invokedAt).toBeNull()
    })
})
