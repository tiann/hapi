import { describe, expect, it, spyOn } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { Store } from './index'
import * as messageFunctions from './messages'
import type { VersionedUpdateResult } from './types'
import { getToolCallInputIndex, transcriptCarriesInput } from './toolCallInputIndex'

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

function acpCall(callId: string, input: unknown, name = 'shell', patch: Record<string, unknown> = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call', callId, name, input, ...patch }
        }
    }
}

function completedMap(state: unknown): Record<string, Record<string, unknown>> {
    const value = state as { completedRequests: Record<string, Record<string, unknown>> }
    return value.completedRequests
}

function ackedState(result: VersionedUpdateResult<unknown>): unknown {
    return result.result === 'success' || result.result === 'version-mismatch' ? result.value : null
}

describe('tool call input index', () => {
    it('builds one map from Claude and ACP call rows and verifies copied inputs', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-shapes', { path: '/tmp' }, null, 'default')
        const question = { questions: [{ question: 'Pick one' }] }
        store.messages.addMessage(session.id, claudeCall('claude-call', question))
        store.messages.addMessage(session.id, acpCall('acp-call', { command: 'ls' }))
        store.messages.addMessage(session.id, acpCall('null-call', null))

        const index = store.messages.getToolCallInputIndex(session.id)

        expect(index.get('claude-call')).toEqual({ name: 'AskUserQuestion', input: question, ambiguous: false })
        expect(index.get('acp-call')).toEqual({ name: 'shell', input: { command: 'ls' }, ambiguous: false })
        expect(index.get('null-call')?.input).toBeNull()
        expect(transcriptCarriesInput(
            { tool: 'AskUserQuestion', toolCallId: 'claude-call', arguments: question },
            'other-id', index
        )).toBe(true)
        // Claude stores no toolCallId: the request id is the call id.
        expect(transcriptCarriesInput(
            { tool: 'AskUserQuestion', arguments: question },
            'claude-call', index
        )).toBe(true)
        expect(transcriptCarriesInput(
            { tool: 'Bash', toolCallId: 'claude-call', arguments: { questions: [{ question: 'Other' }] } },
            'other-id', index
        )).toBe(false)
        expect(transcriptCarriesInput(
            { tool: 'Bash', toolCallId: 'null-call', arguments: { command: 'ls' } },
            'other-id', index
        )).toBe(false)
        expect(transcriptCarriesInput(
            { tool: 'Bash', toolCallId: 'missing-call', arguments: { command: 'ls' } },
            'other-id', index
        )).toBe(false)
        // An async question can stay open across turns: never clear it.
        expect(transcriptCarriesInput(
            { tool: 'request_user_input', toolCallId: 'claude-call', arguments: question },
            'other-id', index
        )).toBe(false)
        store.close()
    })

    it('verifies copied inputs through supported nested message envelopes', () => {
        const store = new Store(':memory:')
        const question = { questions: [{ question: 'Pick one' }] }
        const envelopes = [
            ['message', (record: unknown) => ({ message: record })],
            ['data.message', (record: unknown) => ({ data: { message: record } })],
            ['payload.message', (record: unknown) => ({ payload: { message: record } })]
        ] as const
        for (const [kind, wrap] of envelopes) {
            const session = store.sessions.getOrCreateSession(`index-envelope-${kind}`, { path: '/tmp' }, null, 'default')
            store.messages.addMessage(session.id, wrap(claudeCall('nested-call', question)))
            const index = store.messages.getToolCallInputIndex(session.id)
            expect(transcriptCarriesInput(
                { tool: 'AskUserQuestion', toolCallId: 'nested-call', arguments: question },
                'other-id', index
            )).toBe(true)
        }
        store.close()
    })

    it('finds a Codex child-trace call by its callId and ignores a call inside tool output', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-child-trace', { path: '/tmp' }, null, 'default')
        const question = { questions: [{ question: 'Pick one' }] }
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
        // A tool result that embeds a tool_use-shaped record: output, not a call.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'user',
                    message: { content: [{ type: 'tool_result', tool_use_id: 'real-call', content: 'A' }] },
                    toolUseResult: { type: 'tool_use', id: 'real-call', name: 'AskUserQuestion', input: question }
                }
            }
        })

        const index = store.messages.getToolCallInputIndex(session.id)

        expect(index.get('child-question')).toEqual({ name: 'CodexBash', input: question, ambiguous: false })
        expect(index.has('real-call')).toBe(false)
        expect(transcriptCarriesInput(
            { tool: 'CodexBash', toolCallId: 'child-question', arguments: question }, 'other-id', index
        )).toBe(true)
        store.close()
    })

    it('builds the index once across ACP status ticks and state writes with an unprovable input', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-status-ticks', { path: '/tmp' }, null, 'default')
        const copiedInput = { plan: 'an answer the call cannot prove' }
        const completed = {
            tool: 'plan', toolCallId: 'cursor-plan', arguments: copiedInput,
            createdAt: 1, completedAt: 2, status: 'approved'
        }
        store.messages.addMessage(session.id, acpCall('cursor-plan', null, 'plan'))
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            for (let step = 0; step < 6; step += 1) {
                if (step > 0) {
                    const tick = acpCall('cursor-plan', null, 'plan', {
                        status: 'in_progress', progress: { step }
                    })
                    expect(store.messages.upsertToolCallMessage(session.id, tick, 'cursor-plan').updated).toBe(true)
                }
                const written = store.sessions.updateSessionAgentState(session.id, {
                    requests: step === 0
                        ? { 'request-pending': { tool: 'AskUserQuestion', arguments: { questions: [] }, createdAt: 3 } }
                        : {},
                    completedRequests: { 'request-old': completed }
                }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default', { cacheInputIndex: true })
                expect(written.result).toBe('success')
                expect(completedMap(ackedState(written))['request-old']?.arguments).toEqual(copiedInput)
            }

            expect(transcriptReads).toHaveBeenCalledTimes(1)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('invalidates an in-place input edit and verifies against the new input', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-inplace-edit', { path: '/tmp' }, null, 'default')
        const first = { command: 'echo first' }
        const second = { command: 'echo second' }
        const older = {
            tool: 'shell', toolCallId: 'missing-call', arguments: { command: 'unprovable' },
            createdAt: 1, completedAt: 2, status: 'approved'
        }
        const firstAnswer = {
            tool: 'shell', toolCallId: 'call-1', arguments: first,
            createdAt: 1, completedAt: 2, status: 'approved'
        }
        const secondAnswer = { ...firstAnswer, arguments: second }
        store.messages.addMessage(session.id, acpCall('call-1', first))
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            const initial = store.sessions.updateSessionAgentState(session.id, {
                requests: {}, completedRequests: { 'request-old': older }
            }, session.agentStateVersion, 'default', { cacheInputIndex: true })
            expect(initial.result).toBe('success')
            const built = store.messages.getToolCallInputIndex(session.id)
            expect(built.get('call-1')?.input).toEqual(first)

            const statusTick = acpCall('call-1', first, 'shell', {
                status: 'in_progress', progress: { step: 1 }
            })
            expect(store.messages.upsertToolCallMessage(session.id, statusTick, 'call-1').updated).toBe(true)
            const statusWrite = store.sessions.updateSessionAgentState(session.id, {
                requests: {}, completedRequests: { 'request-old': older }
            }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default', { cacheInputIndex: true })
            expect(statusWrite.result).toBe('success')

            // The same live row keeps its seq and epoch when a later tick
            // changes the input, so only explicit invalidation can see it.
            expect(store.messages.upsertToolCallMessage(session.id, acpCall('call-1', second), 'call-1').updated).toBe(true)
            const written = store.sessions.updateSessionAgentState(session.id, {
                requests: {},
                completedRequests: {
                    'request-old': older,
                    'request-first': firstAnswer,
                    'request-second': secondAnswer
                }
            }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default', { cacheInputIndex: true })
            expect(written.result).toBe('success')
            const completed = completedMap(ackedState(written))
            expect(completed['request-old']?.arguments).toEqual(older.arguments)
            expect(completed['request-first']?.arguments).toEqual(first)
            expect(completed['request-second']?.arguments).toBeNull()

            const rebuilt = store.messages.getToolCallInputIndex(session.id)
            expect(rebuilt).not.toBe(built)
            expect(rebuilt.get('call-1')?.input).toEqual(second)
            expect(transcriptReads).toHaveBeenCalledTimes(2)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('invalidates an in-place tool name edit', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-inplace-name-edit', { path: '/tmp' }, null, 'default')
        const input = { command: 'echo unchanged' }
        store.messages.addMessage(session.id, acpCall('call-1', input, 'shell'))
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            const built = store.messages.getToolCallInputIndex(session.id)
            expect(built.get('call-1')?.name).toBe('shell')

            expect(store.messages.upsertToolCallMessage(
                session.id,
                acpCall('call-1', input, 'editor'),
                'call-1'
            ).updated).toBe(true)

            const rebuilt = store.messages.getToolCallInputIndex(session.id)
            expect(rebuilt).not.toBe(built)
            expect(rebuilt.get('call-1')?.name).toBe('editor')
            expect(transcriptReads).toHaveBeenCalledTimes(2)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    it('reads the full transcript only for the first of successive verified completions in an active session', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-compaction-retention', { path: '/tmp' }, null, 'default')
        expect(store.sessions.setSessionActive(session.id, true, Date.now(), 'default')).toBe(true)
        const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
        try {
            for (let step = 0; step < 3; step += 1) {
                const callId = `call-${step}`
                const requestId = `request-${step}`
                const input = { command: `echo ${step}` }
                store.messages.addMessage(session.id, acpCall(callId, input))
                const written = store.sessions.updateSessionAgentState(session.id, {
                    requests: {},
                    completedRequests: {
                        [requestId]: {
                            tool: 'shell', toolCallId: callId, arguments: input,
                            createdAt: step * 2 + 1, completedAt: step * 2 + 2, status: 'approved'
                        }
                    }
                }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default', { cacheInputIndex: true })
                expect(written.result).toBe('success')
                expect(completedMap(ackedState(written))[requestId]?.arguments).toBeNull()
            }

            expect(transcriptReads).toHaveBeenCalledTimes(1)
            expect(store.sessions.getSession(session.id)?.active).toBe(true)
            const index = store.messages.getToolCallInputIndex(session.id)
            for (let step = 0; step < 3; step += 1) {
                expect(index.get(`call-${step}`)?.input).toEqual({ command: `echo ${step}` })
            }
            expect(transcriptReads).toHaveBeenCalledTimes(1)
        } finally {
            transcriptReads.mockRestore()
            store.close()
        }
    })

    for (const cacheInputIndex of [undefined, false] as const) {
        it(`does not retain an input index across agent-state writes when caching is ${cacheInputIndex === undefined ? 'omitted' : 'false'}`, () => {
            const store = new Store(':memory:')
            const mode = cacheInputIndex === undefined ? 'omitted' : 'false'
            const session = store.sessions.getOrCreateSession(`index-transient-${mode}`, { path: '/tmp' }, null, 'default')
            const input = { command: 'echo transient' }
            const completed = {
                tool: 'shell', toolCallId: 'call-transient', arguments: input,
                createdAt: 1, completedAt: 2, status: 'approved'
            }
            store.messages.addMessage(session.id, acpCall('call-transient', input))
            const options = cacheInputIndex === undefined ? undefined : { cacheInputIndex }
            const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
            try {
                for (let step = 0; step < 2; step += 1) {
                    const written = store.sessions.updateSessionAgentState(session.id, {
                        requests: {}, completedRequests: { 'request-transient': completed }
                    }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default', options)
                    expect(written.result).toBe('success')
                    expect(completedMap(ackedState(written))['request-transient']?.arguments).toBeNull()
                    expect(transcriptReads).toHaveBeenCalledTimes(step + 1)
                }

                store.messages.getToolCallInputIndex(session.id)
                expect(transcriptReads).toHaveBeenCalledTimes(3)
            } finally {
                transcriptReads.mockRestore()
                store.close()
            }
        })
    }

    for (const kind of ['creation', 'adoption'] as const) {
        it(`does not retain an input index built by session ${kind}`, () => {
            const store = new Store(':memory:')
            const id = `index-inactive-${kind}`
            const input = { command: `echo ${kind}` }
            if (kind === 'adoption') {
                store.sessions.getOrCreateSession(
                    `machine-spawn:${id}`, { path: '/tmp' }, null, 'default',
                    undefined, undefined, undefined, id
                )
                store.messages.addMessage(id, acpCall('call-write', input))
                store.messages.releaseToolCallInputIndex(id)
            }
            const agentState = {
                requests: {},
                completedRequests: {
                    'request-write': {
                        tool: 'shell', toolCallId: 'call-write', arguments: input,
                        createdAt: 1, completedAt: 2, status: 'approved'
                    }
                }
            }
            const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
            try {
                const written = kind === 'creation'
                    ? store.sessions.getOrCreateSession(
                        'index-create-with-input', { path: '/tmp' }, agentState, 'default',
                        undefined, undefined, undefined, id
                    )
                    : store.sessions.adoptPreallocatedSession(
                        id, 'index-adopt-with-input', { path: '/tmp' }, agentState, 'default'
                    )
                expect(written.id).toBe(id)
                expect(transcriptReads).toHaveBeenCalledTimes(1)

                store.messages.getToolCallInputIndex(id)

                expect(transcriptReads).toHaveBeenCalledTimes(2)
            } finally {
                transcriptReads.mockRestore()
                store.close()
            }
        })

        it(`does not build an input index during ${kind} without copied inputs`, () => {
            const store = new Store(':memory:')
            const id = `index-no-copies-${kind}`
            if (kind === 'adoption') {
                store.sessions.getOrCreateSession(
                    `machine-spawn:${id}`, { path: '/tmp' }, null, 'default',
                    undefined, undefined, undefined, id
                )
                store.messages.releaseToolCallInputIndex(id)
            }
            const agentState = {
                requests: {},
                completedRequests: {
                    'request-compacted': {
                        tool: 'shell', toolCallId: 'call-write', arguments: null,
                        createdAt: 1, completedAt: 2, status: 'approved'
                    }
                }
            }
            const transcriptReads = spyOn(messageFunctions, 'getAllMessages')
            try {
                if (kind === 'creation') {
                    store.sessions.getOrCreateSession(
                        'index-create-without-copies', { path: '/tmp' }, agentState, 'default',
                        undefined, undefined, undefined, id
                    )
                } else {
                    store.sessions.adoptPreallocatedSession(
                        id, 'index-adopt-without-copies', { path: '/tmp' }, agentState, 'default'
                    )
                }

                expect(transcriptReads).toHaveBeenCalledTimes(0)
            } finally {
                transcriptReads.mockRestore()
                store.close()
            }
        })
    }

    it('does not reuse a deleted session\'s cached index when a session is recreated with the same head and epoch', () => {
        const store = new Store(':memory:')
        const question = { questions: [{ question: 'Pick one' }] }
        const original = store.sessions.getOrCreateSession('index-reincarnate', { path: '/tmp' }, null, 'default')
        store.messages.addMessage(original.id, claudeCall('call-1', question))
        // Build and cache the map for the original row.
        store.messages.getToolCallInputIndex(original.id)

        expect(store.sessions.deleteSession(original.id, 'default')).toBe(true)

        // A direct store caller recreates the same session id with one
        // unrelated message: head sequence and message epoch return to the
        // values the deleted row had.
        const recreated = store.sessions.getOrCreateSession(
            'index-reincarnate', { path: '/tmp' }, null, 'default',
            undefined, undefined, undefined, original.id
        )
        expect(recreated.id).toBe(original.id)
        store.messages.addMessage(recreated.id, { role: 'user', content: { type: 'text', text: 'a new conversation' } })

        // The old call id is gone from the transcript: a write carrying it
        // must keep its copied input.
        const stored = { tool: 'AskUserQuestion', toolCallId: 'call-1', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
        const written = store.sessions.updateSessionAgentState(recreated.id, {
            requests: {}, completedRequests: { 'req-1': stored }
        }, store.sessions.getSession(recreated.id)?.agentStateVersion ?? 0, 'default')
        expect(written.result).toBe('success')
        expect(completedMap(ackedState(written))['req-1']?.arguments).toEqual(question)
        store.close()
    })

    it('extends the index from appended rows across interleaved agent-state writes', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-appended-writes', { path: '/tmp' }, null, 'default')
        const input = { command: 'ls' }
        const completed = {
            tool: 'shell', toolCallId: 'late-call', arguments: input,
            createdAt: 1, completedAt: 2, status: 'approved'
        }
        const initial = store.sessions.updateSessionAgentState(session.id, {
            requests: {}, completedRequests: { 'request-late': completed }
        }, session.agentStateVersion, 'default')
        expect(initial.result).toBe('success')
        expect(completedMap(ackedState(initial))['request-late']?.arguments).toEqual(input)
        const index = store.messages.getToolCallInputIndex(session.id)

        for (let step = 0; step < 12; step += 1) {
            store.messages.addMessage(session.id, `filler-${step}`)
            if (step === 5) store.messages.addMessage(session.id, acpCall('late-call', input))
            const written = store.sessions.updateSessionAgentState(session.id, {
                requests: step === 11
                    ? { 'request-pending': { tool: 'AskUserQuestion', arguments: { questions: [] }, createdAt: 3 } }
                    : {},
                completedRequests: { 'request-late': completed }
            }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default')
            expect(written.result).toBe('success')
            if (step < 5) expect(store.messages.getToolCallInputIndex(session.id)).toBe(index)
        }

        const finalState = store.sessions.getSession(session.id)?.agentState
        expect(completedMap(finalState)['request-late']?.arguments).toBeNull()
        const extended = store.messages.getToolCallInputIndex(session.id)
        expect(extended).toBe(index)
        expect(extended.get('late-call')?.input).toEqual(input)
        store.close()
    })

    it('keeps an exempt completed input and extends the index from appended rows', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-exempt-write', { path: '/tmp' }, null, 'default')
        const question = { questions: [{ question: 'Pick one' }], isBlocking: false }
        const completed = {
            tool: 'request_user_input', toolCallId: 'async-call', arguments: question,
            createdAt: 1, completedAt: 2, status: 'approved'
        }
        const index = store.messages.getToolCallInputIndex(session.id)
        const initial = store.sessions.updateSessionAgentState(session.id, {
            requests: {}, completedRequests: { 'request-async': completed }
        }, session.agentStateVersion, 'default')
        expect(initial.result).toBe('success')

        store.messages.addMessage(session.id, 'new transcript head')
        const written = store.sessions.updateSessionAgentState(session.id, {
            requests: { 'request-pending': { tool: 'AskUserQuestion', arguments: { questions: [] }, createdAt: 3 } },
            completedRequests: { 'request-async': completed }
        }, store.sessions.getSession(session.id)?.agentStateVersion ?? 0, 'default')

        expect(written.result).toBe('success')
        expect(completedMap(ackedState(written))['request-async']?.arguments).toEqual(question)
        expect(store.messages.getToolCallInputIndex(session.id)).toBe(index)
        store.close()
    })

    it('memoizes unchanged heads and extends the same index from appended rows', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-memo', { path: '/tmp' }, null, 'default')
        const first = store.messages.getToolCallInputIndex(session.id)
        expect(store.messages.getToolCallInputIndex(session.id)).toBe(first)

        store.messages.addMessage(session.id, claudeCall('late-call', { command: 'ls' }))
        const afterAppend = store.messages.getToolCallInputIndex(session.id)
        expect(afterAppend).toBe(first)
        expect(afterAppend.has('late-call')).toBe(true)
        expect(store.messages.getToolCallInputIndex(session.id)).toBe(afterAppend)

        const db = (store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db
        db.run('INSERT INTO message_epochs (session_id, epoch) VALUES (?, 1) ON CONFLICT(session_id) DO UPDATE SET epoch = epoch + 1', session.id)
        const afterEpoch = store.messages.getToolCallInputIndex(session.id)
        expect(afterEpoch).not.toBe(afterAppend)
        store.close()
    })
})
