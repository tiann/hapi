import { describe, expect, it, spyOn } from 'bun:test'
import { AgentStateSchema } from '@hapi/protocol/schemas'
import { Store } from '../store'
import * as messageFunctions from '../store/messages'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

type RawDb = {
    run: (sql: string, ...params: unknown[]) => void
    prepare: (sql: string) => { get: (...params: unknown[]) => unknown }
}

function claudeCall(id: string, input: unknown): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input }] } }
        }
    }
}

describe('SessionCache answered request inputs', () => {
    it('serves a legacy row compacted only where the matching call carries the input', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('legacy-answered', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        // A row written before the hub compacted answered inputs on update.
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, createdAt: 2 } },
                completedRequests: {
                    'call-async': { tool: 'request_user_input', arguments: { ...question, isBlocking: false }, createdAt: 1, completedAt: 2, status: 'approved' },
                    'call-answered': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' },
                    'call-uncertain': { tool: 'Bash', arguments: { command: 'npm test' }, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }),
            stored.id
        )
        store.messages.addMessage(stored.id, claudeCall('call-answered', question))

        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)

        const access = cache.resolveSessionAccess(stored.id, 'default')

        expect(access.ok ? access.session.agentState : null).toEqual({
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, createdAt: 2 } },
            completedRequests: {
                'call-async': { tool: 'request_user_input', arguments: { ...question, isBlocking: false }, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-answered': { tool: 'AskUserQuestion', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-uncertain': { tool: 'Bash', arguments: { command: 'npm test' }, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        // Reading never writes the compact form back to the row.
        expect(db.prepare('SELECT agent_state FROM sessions WHERE id = ?').get(stored.id) as { agent_state: string }).toMatchObject({
            agent_state: expect.stringContaining('npm test')
        })
        store.close()
    })

    it('defers legacy transcript indexes during reloadAll until session access', () => {
        const store = new Store(':memory:')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const db = (store as unknown as { db: RawDb }).db
        const storedSessions = ['legacy-startup-a', 'legacy-startup-b'].map((tag, index) => {
            const stored = store.sessions.getOrCreateSession(tag, { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
            const callId = `call-startup-${index}`
            store.messages.addMessage(stored.id, claudeCall(callId, question))
            db.run(
                'UPDATE sessions SET agent_state = ? WHERE id = ?',
                JSON.stringify({
                    requests: {},
                    completedRequests: {
                        [callId]: { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
                    }
                }),
                stored.id
            )
            return { stored, callId }
        })

        let indexBuilds = 0
        const realGetToolCallInputIndex = store.messages.getToolCallInputIndex.bind(store.messages)
        store.messages.getToolCallInputIndex = (sessionId: string) => {
            indexBuilds += 1
            return realGetToolCallInputIndex(sessionId)
        }
        try {
            const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
            cache.reloadAll()
            expect(indexBuilds).toBe(0)

            const first = storedSessions[0]!
            const access = cache.resolveSessionAccess(first.stored.id, 'default')
            expect(access.ok).toBe(true)
            expect(indexBuilds).toBe(1)
            expect(access.ok ? access.session.agentState : null).toMatchObject({
                completedRequests: { [first.callId]: { arguments: null } }
            })
        } finally {
            delete (store.messages as { getToolCallInputIndex?: unknown }).getToolCallInputIndex
            store.close()
        }
    })

    it('clears deferred input compaction when deleting a session', async () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('legacy-deleted', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const callId = 'call-deleted'
        store.messages.addMessage(stored.id, claudeCall(callId, question))
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: {},
                completedRequests: {
                    [callId]: { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }),
            stored.id
        )
        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
        cache.reloadAll()
        const deferredIds = (cache as unknown as { inputCompactionDeferredSessionIds: Set<string> }).inputCompactionDeferredSessionIds
        expect(deferredIds.has(stored.id)).toBe(true)

        await cache.deleteSession(stored.id)

        expect(deferredIds.has(stored.id)).toBe(false)
        store.close()
    })

    it('does not build the tool-call input index when no stored entry carries a copied input', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('cache-index-skip', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        // The transcript has call rows to index, and the row's answers are
        // all already compacted: there is nothing left to verify.
        store.messages.addMessage(stored.id, claudeCall('call-1', question))
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: {},
                completedRequests: {
                    'call-1': { tool: 'AskUserQuestion', arguments: null, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }),
            stored.id
        )

        // A refresh must not scan the transcript for call inputs when the
        // stored state has no copied input to verify.
        let indexBuilds = 0
        const realGetToolCallInputIndex = store.messages.getToolCallInputIndex.bind(store.messages)
        store.messages.getToolCallInputIndex = (sessionId: string) => {
            indexBuilds += 1
            return realGetToolCallInputIndex(sessionId)
        }
        try {
            const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
            const access = cache.resolveSessionAccess(stored.id, 'default')
            expect(access.ok).toBe(true)
            expect(indexBuilds).toBe(0)
        } finally {
            delete (store.messages as { getToolCallInputIndex?: unknown }).getToolCallInputIndex
        }
        store.close()
    })

    it('releases the input index after refreshing an inactive session', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('index-inactive-refresh', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const callInput = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const copiedInput = { questions: [{ question: 'A different question', options: [{ label: 'B' }] }] }
        const answered = {
            tool: 'AskUserQuestion', arguments: callInput,
            createdAt: 1, completedAt: 2, status: 'approved' as const
        }
        const unproven = {
            tool: 'AskUserQuestion', arguments: copiedInput,
            createdAt: 1, completedAt: 2, status: 'approved' as const
        }
        store.messages.addMessage(stored.id, claudeCall('call-answered', callInput))
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: {},
                completedRequests: { 'call-answered': answered, 'call-unproven': unproven }
            }),
            stored.id
        )
        const expectedState = {
            requests: {},
            completedRequests: {
                'call-answered': { ...answered, arguments: null },
                'call-unproven': unproven
            }
        }
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
            const first = cache.resolveSessionAccess(stored.id, 'default')
            expect(first.ok ? first.session.agentState : null).toEqual(expectedState)
            expect(transcriptReads).toHaveBeenCalledTimes(1)

            cache.reloadAll()
            const second = cache.resolveSessionAccess(stored.id, 'default')
            expect(second.ok ? second.session.agentState : null).toEqual(expectedState)
            expect(transcriptReads).toHaveBeenCalledTimes(2)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it.each(['session end', 'inactivity expiry'] as const)('releases the input index on %s and rebuilds it on later access', (transition) => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession(`index-inactive-${transition}`, { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const callInput = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const callId = `call-${transition}`
        store.messages.addMessage(stored.id, claudeCall(callId, callInput))
        const completed = {
            tool: 'AskUserQuestion', toolCallId: callId, arguments: callInput,
            createdAt: 1, completedAt: 2, status: 'approved'
        }
        const written = store.sessions.updateSessionAgentState(stored.id, {
            requests: {}, completedRequests: { 'request-1': completed }
        }, stored.agentStateVersion, 'default')
        expect(written).toMatchObject({
            result: 'success',
            value: { completedRequests: { 'request-1': { arguments: null } } }
        })

        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
        const now = Date.now()
        cache.markSessionActive(stored.id, now)
        store.messages.getToolCallInputIndex(stored.id)
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            if (transition === 'session end') {
                cache.handleSessionEnd({ sid: stored.id, time: now })
            } else {
                expect(cache.expireInactive(now + 30_001)).toEqual([stored.id])
            }
            expect(cache.getSession(stored.id)?.active).toBe(false)

            const rebuilt = store.messages.getToolCallInputIndex(stored.id)
            expect(rebuilt.get(callId)?.input).toEqual(callInput)
            expect(transcriptReads).toHaveBeenCalledTimes(1)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('releases a retained input index when an inactive refresh has no copied inputs', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('index-inactive-without-inputs', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        store.messages.addMessage(stored.id, claudeCall('call-inactive', question))
        store.messages.getToolCallInputIndex(stored.id)
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
            expect(cache.refreshSession(stored.id, { deferInputCompaction: true })?.active).toBe(false)

            store.messages.getToolCallInputIndex(stored.id)

            expect(transcriptReads).toHaveBeenCalledTimes(1)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('keeps a valid source completion when the target stored a malformed entry', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const valid = {
            tool: 'AskUserQuestion', arguments: question,
            createdAt: 1, completedAt: 2, status: 'approved' as const
        }
        const source = cache.getOrCreateSession('merge-valid-source', { path: '/tmp', host: 'h' }, {
            requests: {}, completedRequests: { 'req-shared': valid }
        }, 'default')
        const target = cache.getOrCreateSession('merge-malformed-target', { path: '/tmp', host: 'h' }, null, 'default')
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({ requests: {}, completedRequests: { 'req-shared': null } }),
            target.id
        )

        await cache.mergeSessionHistory(source.id, target.id, 'default')

        const expected = { requests: {}, completedRequests: { 'req-shared': valid } }
        const stored = store.sessions.getSession(target.id)?.agentState
        expect(stored).toEqual(expected)
        expect(AgentStateSchema.safeParse(stored).success).toBe(true)
        expect(cache.getSession(target.id)?.agentState).toEqual(expected)
        store.close()
    })

    it('releases the input index after a merge compacts the last copied input into an inactive target', async () => {
        const store = new Store(':memory:')
        const source = store.sessions.getOrCreateSession('index-merge-source', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const target = store.sessions.getOrCreateSession('index-merge-target', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        store.messages.addMessage(source.id, claudeCall('call-merged', question))
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: {},
                completedRequests: {
                    'call-merged': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }),
            source.id
        )
        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            await cache.mergeSessionHistory(source.id, target.id, 'default')

            expect(store.sessions.getSession(target.id)?.active).toBe(false)
            expect(cache.getSession(target.id)?.active).toBe(false)
            expect(store.sessions.getSession(target.id)?.agentState).toMatchObject({
                completedRequests: { 'call-merged': { arguments: null } }
            })
            const readsAfterMerge = transcriptReads.mock.calls.length
            store.messages.getToolCallInputIndex(target.id)
            expect(transcriptReads).toHaveBeenCalledTimes(readsAfterMerge + 1)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('reads the target transcript once across successive completions in a cache-active session', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)
        const target = cache.getOrCreateSession('index-cache-active-target', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        cache.markSessionActive(target.id)
        expect(cache.getSession(target.id)?.active).toBe(true)
        expect(store.sessions.getSession(target.id)?.active).toBe(false)
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        const targetTranscriptReads = () => transcriptReads.mock.calls.filter(([, sessionId]) => sessionId === target.id).length
        const completedRequests: Record<string, unknown> = {}
        try {
            for (let step = 0; step < 3; step += 1) {
                const callId = `call-cache-${step}`
                const requestId = `request-cache-${step}`
                const question = { questions: [{ question: `Pick ${step}`, options: [{ label: 'A' }] }] }
                store.messages.addMessage(target.id, claudeCall(callId, question))
                completedRequests[requestId] = {
                    tool: 'AskUserQuestion', toolCallId: callId, arguments: question,
                    createdAt: step * 2 + 1, completedAt: step * 2 + 2, status: 'approved'
                }
                const written = store.sessions.updateSessionAgentState(target.id, {
                    requests: {}, completedRequests
                }, store.sessions.getSession(target.id)?.agentStateVersion ?? 0, 'default', { cacheInputIndex: true })
                expect(written.result).toBe('success')
                expect(store.sessions.getSession(target.id)?.agentState).toMatchObject({
                    completedRequests: { [requestId]: { arguments: null } }
                })
                cache.refreshSession(target.id)
                expect(cache.getSession(target.id)?.active).toBe(true)
            }

            expect(targetTranscriptReads()).toBe(1)
            store.messages.getToolCallInputIndex(target.id)
            expect(targetTranscriptReads()).toBe(1)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('serves every copied input of a legacy agy session that has no matching call', () => {
        const store = new Store(':memory:')
        const stored = store.sessions.getOrCreateSession('legacy-answered-agy', { path: '/tmp', host: 'h', flavor: 'agy' }, null, 'default')
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const db = (store as unknown as { db: RawDb }).db
        db.run(
            'UPDATE sessions SET agent_state = ? WHERE id = ?',
            JSON.stringify({
                requests: {},
                completedRequests: {
                    'call-answered': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }),
            stored.id
        )

        const cache = new SessionCache(store, { emit() {} } as unknown as EventPublisher)

        const access = cache.resolveSessionAccess(stored.id, 'default')

        // agy asks through its extension form; with no transcript call the
        // copied input is the only place the questions live, whatever the
        // session's flavor says.
        expect(access.ok ? access.session.agentState : null).toEqual({
            requests: {},
            completedRequests: {
                'call-answered': { tool: 'AskUserQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        })
        store.close()
    })
})
