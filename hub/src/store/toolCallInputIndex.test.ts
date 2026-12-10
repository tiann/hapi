import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { Store } from './index'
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

function acpCall(callId: string, input: unknown, name = 'shell'): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call', callId, name, input }
        }
    }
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

    it('memoizes until the message head or epoch changes', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('index-memo', { path: '/tmp' }, null, 'default')
        const first = store.messages.getToolCallInputIndex(session.id)
        expect(store.messages.getToolCallInputIndex(session.id)).toBe(first)

        store.messages.addMessage(session.id, claudeCall('late-call', { command: 'ls' }))
        const afterAppend = store.messages.getToolCallInputIndex(session.id)
        expect(afterAppend).not.toBe(first)
        expect(afterAppend.has('late-call')).toBe(true)
        expect(store.messages.getToolCallInputIndex(session.id)).toBe(afterAppend)

        const db = (store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db
        db.run('INSERT INTO message_epochs (session_id, epoch) VALUES (?, 1) ON CONFLICT(session_id) DO UPDATE SET epoch = epoch + 1', session.id)
        const afterEpoch = store.messages.getToolCallInputIndex(session.id)
        expect(afterEpoch).not.toBe(afterAppend)
        store.close()
    })
})
