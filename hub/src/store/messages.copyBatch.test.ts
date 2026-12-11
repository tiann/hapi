import { describe, expect, it } from 'bun:test'
import { Store } from './index'

describe('copyMessagesToSession', () => {
    it('copies a prefix in one transaction and bumps epoch once', () => {
        const store = new Store(':memory:')
        const source = store.sessions.getOrCreateSession('src', { path: '/tmp' }, null, 'default')
        const child = store.sessions.getOrCreateSession('child', { path: '/tmp' }, null, 'default')

        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'one' } }, 'local-1')
        store.messages.markMessagesInvoked(source.id, ['local-1'], Date.now())
        store.messages.addMessage(source.id, { role: 'agent', content: { type: 'text', text: 'a1' } })
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'two' } }, 'local-2')
        store.messages.markMessagesInvoked(source.id, ['local-2'], Date.now())

        const beforeEpoch = store.messages.getMessageEpoch(child.id)
        const prefix = store.messages.getAllMessages(source.id).slice(0, 2)
        const copied = store.messages.copyMessagesToSession(
            child.id,
            prefix.map((message) => ({
                content: message.content,
                createdAt: message.createdAt,
                localId: message.localId,
                invokedAt: message.invokedAt,
                scheduledAt: message.scheduledAt
            }))
        )

        expect(copied).toBe(2)
        expect(store.messages.getAllMessages(child.id)).toHaveLength(2)
        expect(store.messages.getMessageEpoch(child.id)).toBe(beforeEpoch + 1)
    })

    it('carries receivedAt and agentDelivered through, not just createdAt (#1717 cold-review round 34)', () => {
        // A batch copy (fork hydration) moves EXISTING history, so a
        // footer's real hub arrival and delivery disposition belong to
        // the original event, not to the moment it was copied — same
        // reasoning `copyMessageToSession` (the single-row path) already
        // applies. Dropping `receivedAt` here let a footer's position be
        // judged on `createdAt` (the runner's own, possibly slow clock)
        // instead, which could place a late-arriving footer "before" the
        // prompt that actually preceded its real arrival.
        const store = new Store(':memory:')
        const child = store.sessions.getOrCreateSession('child-received-at', { path: '/tmp' }, null, 'default')
        const base = Date.now() - 600_000

        store.messages.copyMessagesToSession(child.id, [{
            content: { role: 'agent', content: { type: 'text', text: 'slow footer' } },
            createdAt: base,
            localId: null,
            invokedAt: null,
            scheduledAt: null,
            deliveryState: undefined,
            receivedAt: base + 11_000,
            agentDelivered: 1
        }])

        const [copiedFooter] = store.messages.getAllMessages(child.id)
        expect(copiedFooter?.receivedAt).toBe(base + 11_000)
        expect(copiedFooter?.agentDelivered).toBe(1)
    })
})
