import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

describe('SessionCache answered request inputs', () => {
    it('serves a legacy row compacted while preserving pending, async questions, and Cursor plans', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('legacy-answered', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const asyncQuestion = { ...question, isBlocking: false }
        const plan = { plan: '# Plan' }
        const rawLegacy = JSON.stringify({
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, createdAt: 2 } },
            completedRequests: {
                'call-answered': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-async': { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                'call-plan': { tool: 'CursorCreatePlan', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            rawLegacy,
            stored.id
        )

        const publisher = { emit: (_event: SyncEvent) => {} } as unknown as EventPublisher
        const cache = new SessionCache(store, publisher)

        expect(cache.refreshSession(stored.id)?.agentState).toEqual({
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, createdAt: 2 } },
            completedRequests: {
                'call-answered': { tool: 'AskUserQuestion', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-async': { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                'call-plan': { tool: 'CursorCreatePlan', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        // Reading a legacy row must not mutate SQLite.
        expect(store.sessions.getSession(stored.id)?.agentState).toEqual(JSON.parse(rawLegacy))
        store.close()
    })

    it('serves a legacy Codex MCP approval without clearing its arguments', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('legacy-codex-mcp', { path: '/tmp', host: 'h', flavor: 'codex' }, null, 'default')
        const rawLegacy = JSON.stringify({
            requests: {},
            completedRequests: {
                'approval-1': { tool: 'search_issues', arguments: {
                    message: 'Allow GitHub search?',
                    serverName: 'github',
                    toolTitle: 'Search issues',
                    toolDescription: 'Search GitHub issues',
                    toolParams: { query: 'is:open bug' },
                    toolParamsDisplay: { query: 'is:open bug' }
                }, status: 'approved' }
            }
        })
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            rawLegacy,
            stored.id
        )

        const publisher = { emit: (_event: SyncEvent) => {} } as unknown as EventPublisher
        const cache = new SessionCache(store, publisher)

        expect(cache.refreshSession(stored.id)?.agentState).toEqual(JSON.parse(rawLegacy))
        expect(store.sessions.getSession(stored.id)?.agentState).toEqual(JSON.parse(rawLegacy))
        store.close()
    })
})
