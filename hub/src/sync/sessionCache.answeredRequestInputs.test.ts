import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

describe('SessionCache answered request inputs', () => {
    it('serves a legacy session with synchronous inputs cleared and async-question inputs kept', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('legacy-answered', { path: '/tmp', host: 'h' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        // A row written before the hub compacted these inputs on update.
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, createdAt: 2 } },
                completedRequests: {
                    'call-async': { tool: 'request_user_input', arguments: { ...question, isBlocking: false }, createdAt: 1, completedAt: 2, status: 'approved' },
                    'call-answered': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }),
            stored.id
        )

        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)

        const access = cache.resolveSessionAccess(stored.id, 'default')

        expect(access.ok ? access.session.agentState : null).toEqual({
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, createdAt: 2 } },
            completedRequests: {
                'call-async': { tool: 'request_user_input', arguments: { ...question, isBlocking: false }, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-answered': { tool: 'AskUserQuestion', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        store.close()
    })
})