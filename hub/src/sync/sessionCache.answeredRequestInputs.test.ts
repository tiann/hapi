import { describe, expect, it } from 'bun:test'
import type { AgentState, SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

describe('SessionCache answered request inputs', () => {
    it('keeps marked answered inputs when the tool call message is not stored', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('unconfirmed-cache', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const raw = JSON.stringify({
            requests: {},
            completedRequests: {
                'call-missing': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            raw,
            stored.id
        )

        const publisher = { emit: (_event: SyncEvent) => {} } as unknown as EventPublisher
        const cache = new SessionCache(store, publisher)

        expect(cache.refreshSession(stored.id)?.agentState).toEqual(JSON.parse(raw))
        store.close()
    })

    it('serves marked transcript input compacted while preserving pending, async questions, and Cursor plans', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('marked-answered', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const asyncQuestion = { ...question, isBlocking: false }
        const plan = { plan: '# Plan' }
        const write = { file_path: '/repo/file.ts', content: 'x' }
        const raw = JSON.stringify({
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 2 } },
            completedRequests: {
                'call-answered': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-write': { tool: 'Write', arguments: write, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-async': { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                'call-plan': { tool: 'CursorCreatePlan', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            raw,
            stored.id
        )
        for (const [id, name, input] of [['call-answered', 'AskUserQuestion', question], ['call-write', 'Write', write]] as const) {
            store.messages.addMessage(stored.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            content: [{ type: 'tool_use', id, name, input }]
                        }
                    }
                }
            })
        }

        const publisher = { emit: (_event: SyncEvent) => {} } as unknown as EventPublisher
        const cache = new SessionCache(store, publisher)

        expect(cache.refreshSession(stored.id)?.agentState).toEqual({
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 2 } },
            completedRequests: {
                'call-answered': { tool: 'AskUserQuestion', arguments: null, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-write': { tool: 'Write', arguments: write, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-async': { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                'call-plan': { tool: 'CursorCreatePlan', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        // Reading the row must not mutate SQLite.
        expect(store.sessions.getSession(stored.id)?.agentState).toEqual(JSON.parse(raw))
        store.close()
    })

    it('serves legacy ACP Edit and Codex MCP approvals without clearing their arguments', () => {
        const store = new Store(':memory:')
        const acp = store.sessions.getOrCreateSession('legacy-acp-edit', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const codex = store.sessions.getOrCreateSession('legacy-codex-mcp', { path: '/tmp', host: 'h', flavor: 'codex' }, null, 'default')
        const acpState: AgentState = {
            requests: {},
            completedRequests: {
                edit: {
                    tool: 'Edit',
                    arguments: { file_path: '/repo/file.ts', old_string: 'before', new_string: 'after' },
                    status: 'approved'
                }
            }
        }
        const codexState: AgentState = {
            requests: {},
            completedRequests: {
                approval: {
                    tool: 'search_issues',
                    arguments: {
                        message: 'Allow GitHub search?',
                        serverName: 'github',
                        toolTitle: 'Search issues',
                        toolDescription: 'Search GitHub issues',
                        toolParams: { query: 'is:open bug' },
                        toolParamsDisplay: { query: 'is:open bug' }
                    },
                    status: 'approved'
                }
            }
        }
        const db = (store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db
        db.run('UPDATE sessions SET agent_state = ? WHERE id = ?', JSON.stringify(acpState), acp.id)
        db.run('UPDATE sessions SET agent_state = ? WHERE id = ?', JSON.stringify(codexState), codex.id)

        const publisher = { emit: (_event: SyncEvent) => {} } as unknown as EventPublisher
        const cache = new SessionCache(store, publisher)

        expect(cache.refreshSession(acp.id)?.agentState).toEqual(acpState)
        expect(cache.refreshSession(codex.id)?.agentState).toEqual(codexState)
        expect(store.sessions.getSession(acp.id)?.agentState).toEqual(acpState)
        expect(store.sessions.getSession(codex.id)?.agentState).toEqual(codexState)
        store.close()
    })
})

describe('legacy Antigravity approval history', () => {
    for (const flavor of ['agy', 'codex']) {
        it(`loads ${flavor} without rewriting stored approvals`, () => {
            const store = new Store(':memory:')
            try {
                const metadata = { path: '/tmp', host: 'h', flavor, ...(flavor === 'agy' ? { agyProtocol: 'acp' } : {}) }
                const approval = { tool: 'Write', arguments: { content: 'large input' }, status: 'approved' as const, createdAt: 1, completedAt: 1 }
                const automatic = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [
                    `call-${i}`, { ...approval, createdAt: 201 - i, completedAt: 201 - i }
                ]))
                const state = {
                    requests: { pending: { tool: 'Write', arguments: { content: 'pending' }, createdAt: 2 } },
                    completedRequests: {
                        ...automatic,
                        manual: { ...approval, completedAt: 2 },
                        question: { ...approval, answers: { choice: ['A'] } }
                    }
                }
                const stored = store.sessions.getOrCreateSession('legacy', metadata, state, 'default')
                const cache = new SessionCache(store, { emit: () => {} } as unknown as EventPublisher)
                const loaded = cache.refreshSession(stored.id)?.agentState
                expect(loaded?.requests).toEqual(state.requests)
                const history = loaded?.completedRequests
                if (flavor === 'agy') {
                    expect(Object.keys(history ?? {})).toHaveLength(202)
                    expect(history?.['call-200']).toBeUndefined()
                    expect(history?.['call-0']?.arguments).toBeNull()
                    expect(history?.manual).toEqual(state.completedRequests.manual)
                    expect(history?.question).toEqual(state.completedRequests.question)
                } else {
                    expect(history).toEqual(state.completedRequests)
                }
                expect(store.sessions.getSession(stored.id)?.agentState).toEqual(state)
            } finally {
                store.close()
            }
        })
    }
})
