import { describe, expect, it } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { getToolCallId } from '@hapi/protocol/messages'
import { Store } from './index'

function makeStore(): Store {
    return new Store(':memory:')
}

function makeSession(store: Store, tag: string) {
    return store.sessions.getOrCreateSession(tag, { path: `/tmp/${tag}` }, null, 'default')
}

type ToolCallFields = {
    name?: string
    input?: unknown
    status?: string
    nativeTitle?: string
    nativeKind?: string
    nativeName?: string
    nativeArgs?: unknown
    progress?: unknown
}

function toolCallContent(
    callId: string,
    fields: ToolCallFields = {},
    reportingOwner?: { machineId: string; hostPid: number; processStartMarker: string },
): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: {
                type: 'tool-call',
                callId,
                name: fields.name ?? 'Read',
                ...(fields.input !== undefined ? { input: fields.input } : {}),
                ...(fields.status !== undefined ? { status: fields.status } : {}),
                ...(fields.nativeTitle !== undefined ? { nativeTitle: fields.nativeTitle } : {}),
                ...(fields.nativeKind !== undefined ? { nativeKind: fields.nativeKind } : {}),
                ...(fields.nativeName !== undefined ? { nativeName: fields.nativeName } : {}),
                ...(fields.nativeArgs !== undefined ? { nativeArgs: fields.nativeArgs } : {}),
                ...(fields.progress !== undefined ? { progress: fields.progress } : {})
            }
        },
        ...(reportingOwner ? { meta: { sentFrom: 'cli', reportingOwner } } : {}),
    }
}

function agentMessageContent(text: string): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'message', message: text }
        }
    }
}

function toolCallResultContent(callId: string, output: unknown): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'tool-call-result', callId, output }
        }
    }
}

function claudeAssistantContent(blocks: unknown[], extra: Record<string, unknown> = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                message: { role: 'assistant', content: blocks },
                ...extra
            }
        }
    }
}

function claudeUserContent(blocks: unknown[], extra: Record<string, unknown> = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'user',
                message: { role: 'user', content: blocks },
                ...extra
            }
        }
    }
}

describe('getLiveToolWork', () => {
    it('ignores open tool calls at or below a generation seq boundary', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-gen-boundary')
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-old', { status: 'in_progress' }),
            'call-old',
        )
        const boundarySeq = store.messages.getMaxSeq(session.id)
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)
        expect(store.messages.getLiveToolWork(session.id, boundarySeq)).toBe(false)
        store.close()
    })

    it('reports open ACP tool calls until their result lands', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-open')

        // Empty session: nothing to wait on.
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { status: 'in_progress' }), 'call-1')
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        // Agent chatter between the call and now does not settle it.
        store.messages.addMessage(session.id, agentMessageContent('still working'))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        store.messages.addMessage(session.id, toolCallResultContent('call-1', 'done'))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('does not latch Archive when an ACP result arrives before its matching start', () => {
        // Newest-first scan sees the start above the earlier result. Without
        // excluding settled ids from the open set, that start would stay open
        // forever and block Archive (#2673 / result-before-call boundary).
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-result-before-call')

        store.messages.addMessage(session.id, toolCallResultContent('call-early', 'done'))
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-early', { status: 'in_progress' }),
            'call-early',
        )

        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.status).toBe('settled')
        expect(detail.openCallIds).toEqual([])
        expect(detail.settledCallIds).toContain('call-early')
        store.close()
    })

    it('closes every call at a human turn for ACP sessions', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-user-turn')

        store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { status: 'in_progress' }), 'call-1')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'new prompt' } })

        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('treats a terminal-status ACP call as settled even without a result row', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-terminal')

        store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { status: 'completed' }), 'call-1')
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('reports open claude tool_use pairs until the matching tool_result lands', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-open')

        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'text', text: 'let me check' }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'sleep 60' } }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        // A tool-result carrier continues the turn but settles the call.
        store.messages.addMessage(session.id, claudeUserContent([
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ran' }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        // A second open call re-opens the work; an unrelated result walks past.
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-2', name: 'Read', input: { path: '/a' } }
        ]))
        store.messages.addMessage(session.id, toolCallResultContent('other-flavor', 'unrelated'))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)

        store.messages.addMessage(session.id, claudeUserContent([
            { type: 'tool_result', tool_use_id: 'tu-2', content: 'read' }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('keeps an unsettled Claude tool_use in openCallIds when a sibling result lands (#2673)', () => {
        // Swing: one of two Claude calls settles — the survivor must stay in
        // openCallIds so the durable latch does not clear on an empty id set.
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-partial-result')
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-a', name: 'Bash', input: { command: 'sleep 60' } },
            { type: 'tool_use', id: 'tu-b', name: 'Read', input: { path: '/a' } },
        ]))
        store.messages.addMessage(session.id, claudeUserContent([
            { type: 'tool_result', tool_use_id: 'tu-a', content: 'ran' },
        ]))
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.status).toBe('open')
        expect(detail.settledCallIds).toContain('tu-a')
        expect(detail.settledCallIds).not.toContain('tu-b')
        expect(detail.openCallIds).toContain('tu-b')
        expect(detail.openCallIds).not.toContain('tu-a')
        store.close()
    })

    it('clears Claude openCallIds when every tool_use has a matching result (#2673 swing)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-both-results')
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-a', name: 'Bash', input: { command: 'echo a' } },
            { type: 'tool_use', id: 'tu-b', name: 'Read', input: { path: '/b' } },
        ]))
        store.messages.addMessage(session.id, claudeUserContent([
            { type: 'tool_result', tool_use_id: 'tu-a', content: 'a' },
            { type: 'tool_result', tool_use_id: 'tu-b', content: 'b' },
        ]))
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.status).toBe('settled')
        expect(detail.openCallIds).toEqual([])
        expect(detail.settledCallIds).toEqual(expect.arrayContaining(['tu-a', 'tu-b']))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('closes claude tool_use at a human turn or a prompt-shaped user row', () => {
        const store = makeStore()
        const sessionHuman = makeSession(store, 'live-work-claude-human-row')
        store.messages.addMessage(sessionHuman.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }
        ]))
        store.messages.addMessage(sessionHuman.id, { role: 'user', content: { type: 'text', text: 'stop' } })
        expect(store.messages.getLiveToolWork(sessionHuman.id)).toBe(false)

        const sessionPrompt = makeSession(store, 'live-work-claude-prompt-row')
        store.messages.addMessage(sessionPrompt.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-1', name: 'Bash', input: {} }
        ]))
        // A claude user passthrough row with no tool_result is a human prompt.
        store.messages.addMessage(sessionPrompt.id, claudeUserContent([
            { type: 'text', text: 'do something else' }
        ]))
        expect(store.messages.getLiveToolWork(sessionPrompt.id)).toBe(false)
        store.close()
    })

    it('stops at a claude turn-end result row, with newer open calls still detected', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-result')

        const claudeResult = (isError = false): unknown => ({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, result: 'done', uuid: 'r1' }
            }
        })

        // Finished turn: open-looking call below the turn's result row is closed.
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-dead', name: 'Bash', input: {} }
        ]))
        // No tool_result ever landed (interrupted turn) — the result row still
        // proves the turn ended.
        store.messages.addMessage(session.id, claudeResult(true))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)

        // A newer round opens work again, regardless of the older result row.
        store.messages.addMessage(session.id, claudeAssistantContent([
            { type: 'tool_use', id: 'tu-live', name: 'Bash', input: {} }
        ]))
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)
        store.close()
    })

    it('ignores hidden claude passthrough rows (sidechain/meta)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-claude-hidden')

        store.messages.addMessage(session.id, claudeAssistantContent(
            [{ type: 'tool_use', id: 'tu-side', name: 'Task', input: {} }],
            { isSidechain: true }
        ))
        expect(store.messages.getLiveToolWork(session.id)).toBe(false)
        store.close()
    })

    it('does not credit a late prior-worker tool call to the replacement owner', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-owner-scope')
        const ownerA = {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
        }
        const keyA = `m1:100:worker-A`
        const keyB = `m1:200:worker-B`
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-a', { status: 'in_progress' }, ownerA),
            'call-a',
        )
        expect(store.messages.getLiveToolWork(session.id)).toBe(true)
        expect(store.messages.getLiveToolWork(session.id, undefined, keyA)).toBe(true)
        // Replacement B must not see A's stamped call as its own work.
        expect(store.messages.getLiveToolWork(session.id, undefined, keyB)).toBe(false)
        store.close()
    })

    it('does not let a foreign Claude result settle the current owner\'s open call', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-foreign-result')
        const ownerB = {
            machineId: 'm1',
            hostPid: 200,
            processStartMarker: 'worker-B',
        }
        const keyB = 'm1:200:worker-B'
        // B's open call, then a late stamped turn-end from A above it.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        role: 'assistant',
                        content: [{ type: 'tool_use', id: 'tu-b', name: 'Bash', input: {} }],
                    },
                },
            },
            meta: { sentFrom: 'cli', reportingOwner: ownerB },
        })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'result', subtype: 'success', is_error: false },
            },
            meta: {
                sentFrom: 'cli',
                reportingOwner: {
                    machineId: 'm1',
                    hostPid: 100,
                    processStartMarker: 'worker-A',
                },
            },
        })
        expect(store.messages.scanLiveToolWork(session.id, undefined, keyB)).toBe('open')
        expect(store.messages.getLiveToolWork(session.id, undefined, keyB)).toBe(true)
        store.close()
    })

    it('does not let a replacement human prompt settle a prior owner\'s open call', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-replacement-prompt')
        const ownerA = {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
        }
        const keyA = 'm1:100:worker-A'
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        role: 'assistant',
                        content: [{ type: 'tool_use', id: 'tu-a', name: 'Bash', input: {} }],
                    },
                },
            },
            meta: { sentFrom: 'cli', reportingOwner: ownerA },
        })
        // Replacement B receives a human prompt above A's open call.
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'continue' } })
        // Unscoped still treats the prompt as a turn boundary.
        expect(store.messages.scanLiveToolWork(session.id)).toBe('settled')
        // Owner-scoped for A must keep scanning and report open.
        expect(store.messages.scanLiveToolWork(session.id, undefined, keyA)).toBe('open')
        expect(store.messages.getLiveToolWork(session.id, undefined, keyA)).toBe(true)
        store.close()
    })

    it('reports settledCallIds for a matching result even when the open call aged out (#2673)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-lookback-settle')
        // Result for call-old, then fill lookback so the open call is gone.
        // Status stays inconclusive (no blanket settle), but settledCallIds
        // must still list call-old so the durable latch can retire that id.
        store.messages.addMessage(session.id, toolCallResultContent('call-old', { ok: true }))
        for (let i = 0; i < 199; i++) {
            store.messages.addMessage(session.id, agentMessageContent(`pad-${i}`))
        }
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.status).toBe('inconclusive')
        expect(detail.settledCallIds).toContain('call-old')
        expect(detail.openCallIds).toEqual([])
        store.close()
    })

    it('keeps an aged-out open call id busy when a different call settles (#2673)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-concurrent-settle')
        // call-a opens first (will age out), call-b opens and completes in-window.
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-a', { status: 'in_progress' }),
            'call-a',
        )
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-b', { status: 'in_progress' }),
            'call-b',
        )
        store.messages.addMessage(session.id, toolCallResultContent('call-b', 'done'))
        for (let i = 0; i < 198; i++) {
            store.messages.addMessage(session.id, agentMessageContent(`pad-${i}`))
        }
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.settledCallIds).toContain('call-b')
        expect(detail.settledCallIds).not.toContain('call-a')
        // call-a aged out of the window — not in openCallIds; durable latch
        // must retain it via openToolCallIds until its own result arrives.
        expect(detail.openCallIds).not.toContain('call-a')
        store.close()
    })

    it('treats cancelled ACP tool-call status as settled (#2673)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-cancelled')
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-cancel', { status: 'in_progress', input: { cmd: 'sleep 30' }, name: 'Bash' }),
            'call-cancel',
        )
        expect(store.messages.scanLiveToolWork(session.id)).toBe('open')
        // Status-only cancel (no name/input) must keep stored arguments.
        store.messages.upsertToolCallMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: { type: 'tool-call', callId: 'call-cancel', status: 'cancelled' },
                },
            },
            'call-cancel',
        )
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.status).toBe('settled')
        expect(detail.settledCallIds).toContain('call-cancel')
        expect(detail.openCallIds).toEqual([])
        const row = store.messages.getAllMessages(session.id)[0]!
        const data = (row.content as { content: { data: Record<string, unknown> } }).content.data
        expect(data.status).toBe('cancelled')
        expect(data.name).toBe('Bash')
        expect(data.input).toEqual({ cmd: 'sleep 30' })
        store.close()
    })

    it('keeps a still-running call open when a sibling cancels (#2673 swing)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-cancel-sibling-open')
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-alive', { status: 'in_progress', input: { cmd: 'build' } }),
            'call-alive',
        )
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-cancel', { status: 'in_progress', input: { cmd: 'sleep' } }),
            'call-cancel',
        )
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-cancel', { status: 'cancelled' }),
            'call-cancel',
        )
        const detail = store.messages.scanLiveToolWorkDetail(session.id)
        expect(detail.status).toBe('open')
        expect(detail.settledCallIds).toContain('call-cancel')
        expect(detail.openCallIds).toContain('call-alive')
        expect(detail.openCallIds).not.toContain('call-cancel')
        store.close()
    })

    it('retires a cancelled call after a text-only turn while keeping a running call (#2673)', () => {
        const store = makeStore()
        const session = makeSession(store, 'live-work-acp-cancel-then-text')
        const owner = {
            machineId: 'm1',
            hostPid: 100,
            processStartMarker: 'worker-A',
        }
        const keyA = 'm1:100:worker-A'
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-cancel', { status: 'in_progress' }, owner),
            'call-cancel',
        )
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-alive', { status: 'in_progress' }, owner),
            'call-alive',
        )
        store.messages.upsertToolCallMessage(
            session.id,
            toolCallContent('call-cancel', { status: 'cancelled' }, owner),
            'call-cancel',
        )
        // Text-only agent turn after cancel — must not re-open the cancelled id
        // or hide the still-running call (#2673).
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: { type: 'message', message: 'cancelled; still working' },
            },
            meta: { sentFrom: 'cli', reportingOwner: owner },
        })
        const detail = store.messages.scanLiveToolWorkDetail(session.id, undefined, keyA)
        expect(detail.status).toBe('open')
        expect(detail.settledCallIds).toContain('call-cancel')
        expect(detail.settledCallIds).not.toContain('call-alive')
        expect(detail.openCallIds).toContain('call-alive')
        expect(detail.openCallIds).not.toContain('call-cancel')
        store.close()
    })
})
