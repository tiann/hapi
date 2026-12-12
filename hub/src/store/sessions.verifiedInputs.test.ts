import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { Store } from './index'
import type { VersionedUpdateResult } from './types'
import type { EventPublisher } from '../sync/eventPublisher'
import { SessionCache } from '../sync/sessionCache'

const question = { questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'A' }] }] }

function acpCall(callId: string, input: unknown, name = 'AskUserQuestion'): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call', callId, name, input }
        }
    }
}

function claudeCall(id: string, input: unknown): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input }] }
            }
        }
    }
}

function setStoredAgentState(store: Store, sessionId: string, agentState: unknown): void {
    const db = (store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db
    db.run('UPDATE sessions SET agent_state = ? WHERE id = ?', JSON.stringify(agentState), sessionId)
}

function completedMap(state: unknown): Record<string, Record<string, unknown>> {
    const value = state as { completedRequests: Record<string, Record<string, unknown>> }
    return value.completedRequests
}

function ackedState(result: VersionedUpdateResult<unknown>): unknown {
    return result.result === 'success' || result.result === 'version-mismatch' ? result.value : null
}

function makeCache(store: Store): SessionCache {
    return new SessionCache(store, { emit() {} } as unknown as EventPublisher)
}

describe('transcript-verified answered inputs', () => {
    it('keeps a form-only agy question when the session reopens as Claude and the call omitted its input', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'verified-form-reopen', { path: '/tmp/p', host: 'h', flavor: 'agy' }, null, 'default'
        )
        const stored = { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        store.sessions.updateSessionAgentState(session.id, {
            requests: {}, completedRequests: { 'form-req': stored }
        }, session.agentStateVersion, 'default')
        // The ACP call the web renders is on the transcript, but it has no
        // input: the state copy is the only place the question text lives.
        store.messages.addMessage(session.id, acpCall('form-req', null))

        const reopened = store.sessions.updateSessionMetadata(
            session.id, { flavor: 'claude' }, session.metadataVersion, 'default'
        )
        expect(reopened.result).toBe('success')

        const loaded = makeCache(store).resolveSessionAccess(session.id, 'default')
        expect(loaded.ok ? completedMap(loaded.session.agentState)['form-req']?.arguments : null).toEqual(question)

        // A new answered entry under the reopened session has the same
        // uncertain call: the write must not clear it either.
        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const written = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: {
                'form-req': stored,
                'new-req': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 3, status: 'approved' }
            }
        }, version, 'default')
        expect(written.result).toBe('success')
        expect(completedMap(ackedState(written))['new-req']?.arguments).toEqual(question)
        expect(completedMap(store.sessions.getSession(session.id)?.agentState)['new-req']?.arguments).toEqual(question)
        store.close()
    })

    it('compacts a legacy row through the cache and the first successful write, and returns the stored row on mismatch', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'verified-legacy-row', { path: '/tmp/p', host: 'h', flavor: 'claude' }, null, 'default'
        )
        const answered = { tool: 'AskUserQuestion', toolCallId: 'call-1', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        const state = { requests: {}, completedRequests: { 'req-1': answered } }
        store.messages.addMessage(session.id, claudeCall('call-1', question))
        // A row written before the hub compacted on write still holds the
        // full copied input.
        setStoredAgentState(store, session.id, state)

        const loaded = makeCache(store).resolveSessionAccess(session.id, 'default')
        expect(loaded.ok ? completedMap(loaded.session.agentState)['req-1']?.arguments : null).toBeNull()

        const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
        const mismatch = store.sessions.updateSessionAgentState(session.id, state, version + 1, 'default')
        expect(mismatch.result).toBe('version-mismatch')
        expect(completedMap(ackedState(mismatch))['req-1']?.arguments).toEqual(question)

        const written = store.sessions.updateSessionAgentState(session.id, state, version, 'default')
        expect(written.result).toBe('success')
        expect(completedMap(ackedState(written))['req-1']?.arguments).toBeNull()
        expect(completedMap(store.sessions.getSession(session.id)?.agentState)['req-1']?.arguments).toBeNull()

        const stale = store.sessions.updateSessionAgentState(session.id, state, version, 'default')
        expect(stale.result).toBe('version-mismatch')
        expect(completedMap(ackedState(stale))['req-1']?.arguments).toBeNull()
        store.close()
    })

    for (const flavor of ['cursor', 'claude']) {
        it(`keeps a completed plan whose call carries no input and whose result is on the page (flavor=${flavor})`, () => {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession(
                `verified-null-input-${flavor}`, { path: '/tmp/p', host: 'h', flavor }, null, 'default'
            )
            const plan = { plan: '## Steps\n1. Inspect\n2. Implement', overview: 'Refactor the module' }
            const answered = { tool: 'CursorCreatePlan', toolCallId: 'plan-call', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' }
            store.messages.addMessage(session.id, acpCall('plan-call', null, 'create_plan'))
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'tool-call-result', callId: 'plan-call', output: 'ok' } }
            })
            setStoredAgentState(store, session.id, { requests: {}, completedRequests: { 'plan-req': answered } })

            const loaded = makeCache(store).resolveSessionAccess(session.id, 'default')
            expect(loaded.ok ? completedMap(loaded.session.agentState)['plan-req']?.arguments : null).toEqual(plan)

            const version = store.sessions.getSession(session.id)?.agentStateVersion ?? 0
            const written = store.sessions.updateSessionAgentState(session.id, {
                requests: {}, completedRequests: { 'plan-req': answered }
            }, version, 'default')
            expect(written.result).toBe('success')
            expect(completedMap(ackedState(written))['plan-req']?.arguments).toEqual(plan)
            store.close()
        })
    }

    it('verifies Codex child-trace calls by their callId and the input they carry', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'verified-child-trace', { path: '/tmp/p', host: 'h', flavor: 'codex' }, null, 'default'
        )
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'agent-run-trace',
                    agentId: 'child-thread',
                    message: { type: 'tool-call', callId: 'child-question', name: 'CodexBash', input: question, id: 'child-event' },
                    id: 'child-event'
                }
            }
        })
        const matching = { tool: 'CodexBash', toolCallId: 'child-question', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        const different = { ...matching, toolCallId: 'child-other', arguments: { ...question, questions: [{ question: 'Other' }] } }
        const result = store.sessions.updateSessionAgentState(session.id, {
            requests: {},
            completedRequests: { 'matching': matching, 'different': different }
        }, session.agentStateVersion, 'default')

        expect(result.result).toBe('success')
        expect(completedMap(ackedState(result))['matching']?.arguments).toBeNull()
        expect(completedMap(ackedState(result))['different']?.arguments).toEqual(different.arguments)
        store.close()
    })
})
