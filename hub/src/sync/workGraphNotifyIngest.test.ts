import { describe, expect, it } from 'bun:test'
import { WORK_GRAPH_MAX_STRING, WORK_GRAPH_MAX_SUMMARY, WorkGraphEventCreateSchema } from '@hapi/protocol'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'
import {
    WORK_AD_DEFAULT_TTL_MS,
    buildOperatorUnblockEvent,
    buildWorkAdFromNotify,
    extractSessionNotifySignal,
    findCurrentMatchingNotifyMessageId,
    findMatchingNotifySummaryInMessages,
    findUniqueMatchingNotifyMessageId,
    ingestNotifySummaryFromMessage,
    isDeliveredOperatorReply,
    isOperatorReplyMessage,
    mapNotifyStatusToWorkAdStatus,
    operatorReplyDeliveredAt
} from './workGraphNotifyIngest'

function assistantOutput(text: string) {
    return {
        role: 'agent',
        content: {
            type: 'output',
            data: {
                type: 'assistant',
                message: {
                    content: [{ type: 'text', text }]
                }
            }
        }
    }
}

function userInbound(text: string, sentFrom: string = 'webapp', extraMeta: Record<string, unknown> = {}) {
    return {
        role: 'user' as const,
        content: { type: 'text' as const, text },
        meta: { sentFrom, ...extraMeta }
    }
}

function agentToolRow() {
    return {
        role: 'agent' as const,
        content: {
            type: 'output',
            data: { type: 'tool_use', name: 'Read', id: 'tool-1' }
        }
    }
}

function notifyFooter(summary: string): string {
    return `Prose.\n\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
        version: 1,
        status: 'done',
        summary
    })}`
}

function ingestNotify(
    store: Store,
    sessionId: string,
    namespace: string,
    content: unknown,
    messageId: string,
    ts: number = Date.now()
) {
    return ingestNotifySummaryFromMessage({
        store,
        namespace,
        sessionId,
        messageId,
        content,
        ts,
        ownerUserId: 1
    })
}

describe('mapNotifyStatusToWorkAdStatus', () => {
    it('maps notify contract statuses onto RFC WorkAd vocabulary', () => {
        expect(mapNotifyStatusToWorkAdStatus('done')).toBe('done')
        expect(mapNotifyStatusToWorkAdStatus('blocked')).toBe('blocked')
        expect(mapNotifyStatusToWorkAdStatus('needs_decision')).toBe('needs_decision')
        expect(mapNotifyStatusToWorkAdStatus('needs_review')).toBe('needs_decision')
        expect(mapNotifyStatusToWorkAdStatus('failed')).toBe('failed')
        expect(mapNotifyStatusToWorkAdStatus('stalled')).toBe('blocked')
        expect(mapNotifyStatusToWorkAdStatus('stale')).toBe('unknown')
        expect(mapNotifyStatusToWorkAdStatus('in_progress')).toBe('in_progress')
        expect(mapNotifyStatusToWorkAdStatus(undefined)).toBe('unknown')
        expect(mapNotifyStatusToWorkAdStatus('weird')).toBe('unknown')
    })
})

describe('buildWorkAdFromNotify field mapping', () => {
    it('maps notify fields per RFC elevation table', () => {
        const ts = 1_700_000_000_000
        const create = buildWorkAdFromNotify({
            sessionId: 'sess-1',
            messageId: 'msg-1',
            ownerUserId: 42,
            flavor: 'claude',
            ts,
            notify: {
                version: 1,
                status: 'done',
                summary: 'Opened PR',
                action: 'review diff',
                agent: 'peer-a',
                project: 'hapi'
            }
        })

        expect(create.event_type).toBe('work_ad')
        expect(create.summary).toBe('Opened PR')
        expect(create.related_session_id).toBe('sess-1')
        expect(create.provenance).toBe('AGENT_NOTIFY_SUMMARY')
        expect(create.idempotency_key).toBe('session:sess-1:message:msg-1:notify')
        expect(create.expires_at).toBe(ts + WORK_AD_DEFAULT_TTL_MS)
        expect(create.principal).toEqual({
            kind: 'agent',
            id: 'session:sess-1',
            on_behalf_of: '42'
        })
        expect(create.tags).toContain('project:hapi')
        expect(create.tags).toContain('agent:peer-a')
        expect(create.payload_json).toMatchObject({
            status: 'done',
            action: 'review diff',
            project: 'hapi',
            agent: 'peer-a',
            messageId: 'msg-1'
        })
    })

    it('never trusts notify.agent as principal.id', () => {
        const create = buildWorkAdFromNotify({
            sessionId: 'sess-xyz',
            messageId: 'msg-1',
            ownerUserId: 1,
            ts: 1000,
            notify: { status: 'done', summary: 'ok', agent: 'forged-peer' }
        })
        expect(create.principal).toEqual({
            kind: 'agent',
            id: 'session:sess-xyz',
            on_behalf_of: '1'
        })
        expect(create.payload_json).toMatchObject({ agent: 'forged-peer' })
    })
})

describe('ingestNotifySummaryFromMessage', () => {
    it('inserts a work_ad ledger row from a well-formed footer', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-ingest', {}, null, 'alpha')
        const content = assistantOutput(
            'All good.\n\nAGENT_NOTIFY_SUMMARY {"version":1,"status":"done","action":"ship it","summary":"Tests green","agent":"worker","project":"hapi"}'
        )

        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: session.namespace,
            sessionId: session.id,
            messageId: 'msg-a',
            content,
            ts: Date.now(),
            ownerUserId: 7,
            flavor: 'claude'
        })

        expect(result?.inserted).toBe(true)
        expect(result?.event.eventType).toBe('work_ad')
        expect(result?.event.summary).toBe('Tests green')
        expect(result?.event.namespace).toBe('alpha')
        expect(result?.event.relatedSessionId).toBe(session.id)
        expect(result?.event.provenance).toBe('AGENT_NOTIFY_SUMMARY')
        expect(result?.event.payloadJson).toMatchObject({
            status: 'done',
            action: 'ship it'
        })

        const listed = store.workGraph.listByRelatedSession('alpha', session.id)
        expect(listed).toHaveLength(1)
        expect(listed[0]!.id).toBe(result!.event.id)
    })

    it('is idempotent for the same message', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-idem', {}, null, 'default')
        const content = assistantOutput(
            'AGENT_NOTIFY_SUMMARY {"status":"blocked","summary":"Waiting on review"}'
        )
        const input = {
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-same',
            content,
            ts: Date.now(),
            ownerUserId: 1
        }

        const first = ingestNotifySummaryFromMessage(input)
        const second = ingestNotifySummaryFromMessage(input)

        expect(first?.inserted).toBe(true)
        expect(second?.inserted).toBe(false)
        expect(second?.event.id).toBe(first?.event.id)
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(1)
    })

    it('isolates ledger rows by namespace', () => {
        const store = new Store(':memory:')
        const alpha = store.sessions.getOrCreateSession('sess-ns', {}, null, 'alpha')
        const content = assistantOutput(
            'AGENT_NOTIFY_SUMMARY {"status":"failed","summary":"Boom"}'
        )

        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'alpha',
            sessionId: alpha.id,
            messageId: 'msg-ns',
            content,
            ts: Date.now(),
            ownerUserId: 1
        })

        expect(result?.inserted).toBe(true)
        expect(store.workGraph.listByRelatedSession('beta', alpha.id)).toHaveLength(0)
        expect(store.workGraph.getEvent(result!.event.id, 'beta')).toBeNull()
        expect(store.workGraph.listByRelatedSession('alpha', alpha.id)).toHaveLength(1)
    })

    it('ignores messages without a well-formed notify footer', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-none', {}, null, 'default')
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-none',
            content: assistantOutput('Just prose, no footer.'),
            ts: Date.now(),
            ownerUserId: 1
        })
        expect(result).toBeNull()
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(0)
    })

    it('warns when a near-miss footer costs the turn its status', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-near', {}, null, 'default')
        const warnings: unknown[][] = []
        const original = console.warn
        console.warn = (...args: unknown[]) => { warnings.push(args) }
        try {
            // Truncated mid-value: the closing brace never arrived.
            const result = ingestNotify(
                store,
                session.id,
                'default',
                assistantOutput('Done.\nAGENT_NOTIFY_SUMMARY {"version":1,"status":"done","summary":"ok'),
                'msg-near'
            )
            expect(result).toBeNull()
        } finally {
            console.warn = original
        }

        expect(warnings).toHaveLength(1)
        expect(String(warnings[0][0])).toContain('AGENT_NOTIFY_SUMMARY')
        expect(warnings[0][1]).toMatchObject({
            reason: 'unterminated-json',
            removedFromDisplay: true,
            sessionId: session.id,
            messageId: 'msg-near'
        })
    })

    it('reports a kept quoted example as lost status, not as a malformed footer', () => {
        // The line is correct prose about the contract and stays on screen, so
        // the log must not call it malformed or claim it was ignored - but the
        // turn still recorded no status, which is the thing worth finding.
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-example', {}, null, 'default')
        const warnings: unknown[][] = []
        const original = console.warn
        console.warn = (...args: unknown[]) => { warnings.push(args) }
        try {
            const result = ingestNotify(
                store,
                session.id,
                'default',
                assistantOutput('Use `AGENT_NOTIFY_SUMMARY {"status":"done"}` at the end.'),
                'msg-example'
            )
            expect(result).toBeNull()
        } finally {
            console.warn = original
        }

        expect(warnings).toHaveLength(1)
        const message = String(warnings[0][0])
        expect(message).toContain('AGENT_NOTIFY_SUMMARY')
        expect(message).not.toContain('malformed')
        expect(message).not.toContain('ignored')
        expect(warnings[0][1]).toMatchObject({
            reason: 'trailing-content',
            removedFromDisplay: false,
            messageId: 'msg-example'
        })
    })

    it('stays quiet for prose, mid-stream snapshots and well-formed footers', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-quiet', {}, null, 'default')
        const warnings: unknown[][] = []
        const original = console.warn
        console.warn = (...args: unknown[]) => { warnings.push(args) }
        try {
            ingestNotify(store, session.id, 'default', assistantOutput('Just prose, no footer.'), 'msg-prose')
            ingestNotify(store, session.id, 'default', assistantOutput(notifyFooter('Shipped')), 'msg-good')
            ingestNotify(store, session.id, 'default', {
                role: 'agent',
                content: {
                    type: 'codex',
                    data: {
                        type: 'message',
                        streamSnapshot: true,
                        live: true,
                        message: 'Working.\nAGENT_NOTIFY_SUMMARY {"version":1,"stat'
                    }
                }
            }, 'msg-live')
        } finally {
            console.warn = original
        }

        expect(warnings).toHaveLength(0)
    })

    it('does not require a chat display setting — capture always runs when well-formed', () => {
        // Kill criterion: display-off does not block capture. This path has no
        // display gate at all; presence of a footer is sufficient.
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-capture', {}, null, 'default')
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-capture',
            content: assistantOutput(
                'AGENT_NOTIFY_SUMMARY {"status":"needs_review","summary":"Please look","action":"review PR"}'
            ),
            ts: Date.now(),
            ownerUserId: 1
        })
        expect(result?.inserted).toBe(true)
        expect(result?.event.payloadJson).toMatchObject({ status: 'needs_decision' })
    })

    it('persists the message timestamp and default expires_at (M2/M3)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-ts', {}, null, 'default')
        const messageTs = 1_650_000_000_000
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-ts',
            content: assistantOutput(
                'AGENT_NOTIFY_SUMMARY {"status":"done","summary":"Historical import"}'
            ),
            ts: messageTs,
            ownerUserId: 1
        })

        expect(result?.inserted).toBe(true)
        expect(result?.event.ts).toBe(messageTs)
        expect(result?.event.expiresAt).toBe(messageTs + WORK_AD_DEFAULT_TTL_MS)
    })

    it('keeps work_ad rows after session delete (append-only audit, M1)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-survive', {}, null, 'default')
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-survive',
            content: assistantOutput(
                'AGENT_NOTIFY_SUMMARY {"status":"done","summary":"Survives delete"}'
            ),
            ts: Date.now(),
            ownerUserId: 1
        })
        expect(result?.inserted).toBe(true)

        expect(store.sessions.deleteSession(session.id, 'default')).toBe(true)
        expect(store.sessions.getSession(session.id)).toBeNull()

        const listed = store.workGraph.listByRelatedSession('default', session.id)
        expect(listed).toHaveLength(1)
        expect(listed[0]!.summary).toBe('Survives delete')
        expect(listed[0]!.id).toBe(result!.event.id)
    })

    it('clamps oversized footer summary to WORK_GRAPH_MAX_SUMMARY (S4)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-bound', {}, null, 'default')
        const oversized = 'x'.repeat(WORK_GRAPH_MAX_SUMMARY + 1)
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-bound',
            content: assistantOutput(
                `AGENT_NOTIFY_SUMMARY {"status":"done","summary":${JSON.stringify(oversized)}}`
            ),
            ts: Date.now(),
            ownerUserId: 1
        })

        expect(result?.inserted).toBe(true)
        expect(result?.event.summary?.length).toBe(WORK_GRAPH_MAX_SUMMARY)
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(1)
    })

    it('elevates max-clamped footer fields without duplicating into payload (bot Minor)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-budget', {}, null, 'default')
        // Three near-max strings previously lived twice (flat + notify_summary)
        // and blew the 32 KiB payload cap → silent null. Flat-only must insert.
        const fat = 'a'.repeat(6_000)
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-budget',
            content: assistantOutput(
                `AGENT_NOTIFY_SUMMARY ${JSON.stringify({
                    status: 'done',
                    summary: 'ok',
                    action: fat,
                    project: fat,
                    agent: fat
                })}`
            ),
            ts: Date.now(),
            ownerUserId: 1
        })

        expect(result?.inserted).toBe(true)
        const payload = result?.event.payloadJson as Record<string, unknown>
        expect(payload).not.toHaveProperty('notify_summary')
        expect(payload?.action).toBe(fat)
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(1)
    })

    it('clamps CJK footer fields by UTF-8 bytes so elevation still inserts', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cjk', {}, null, 'default')
        // 6k CJK × 3 ≈ 54 KiB UTF-8 if unclamped; must not silent-drop.
        const fatCjk = '\u4e2d'.repeat(6_000)
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-cjk',
            content: assistantOutput(
                `AGENT_NOTIFY_SUMMARY ${JSON.stringify({
                    status: 'done',
                    summary: 'ok',
                    action: fatCjk,
                    project: fatCjk,
                    agent: fatCjk
                })}`
            ),
            ts: Date.now(),
            ownerUserId: 1
        })

        expect(result?.inserted).toBe(true)
        const action = (result?.event.payloadJson as { action?: string })?.action ?? ''
        expect(new TextEncoder().encode(action).byteLength).toBeLessThanOrEqual(WORK_GRAPH_MAX_STRING)
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(1)
    })

    it('clamps JSON-escapable ASCII so elevation still inserts', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-esc', {}, null, 'default')
        // Raw UTF-8 clamp would keep 8192 backslashes; JSON.stringify doubles them.
        const fatEsc = '\\'.repeat(8_192)
        const result = ingestNotifySummaryFromMessage({
            store,
            namespace: 'default',
            sessionId: session.id,
            messageId: 'msg-esc',
            content: assistantOutput(
                `AGENT_NOTIFY_SUMMARY ${JSON.stringify({
                    status: 'done',
                    summary: 'ok',
                    action: fatEsc,
                    project: fatEsc,
                    agent: fatEsc
                })}`
            ),
            ts: Date.now(),
            ownerUserId: 1
        })

        expect(result?.inserted).toBe(true)
        const action = (result?.event.payloadJson as { action?: string })?.action ?? ''
        const escaped = JSON.stringify(action).slice(1, -1)
        expect(new TextEncoder().encode(escaped).byteLength).toBeLessThanOrEqual(WORK_GRAPH_MAX_STRING)
        expect(store.workGraph.listByRelatedSession('default', session.id)).toHaveLength(1)
    })
})

describe('ingestNotifySummaryFromMessage cause stamping', () => {
    it('happy path: first unconsumed inbound is the cause; previous work_ad is related', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-happy', {}, null, 'default')

        const firstUser = store.messages.addMessage(session.id, userInbound('do the first thing'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Turn one')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)

        expect(first?.inserted).toBe(true)
        expect(first?.event.relatedEventId).toBeNull()
        expect(first?.event.payloadJson).toMatchObject({
            messageId: firstAssistant.id,
            causeMessageId: firstUser.id,
            causeText: 'do the first thing',
            causeKind: 'webapp',
            causeSeq: firstUser.seq,
            causeCursorMessageId: firstUser.id
        })

        const secondUser = store.messages.addMessage(session.id, userInbound('do the second thing', 'cli'))
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Turn two')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)

        expect(second?.inserted).toBe(true)
        expect(second?.event.relatedEventId).toBe(first!.event.id)
        expect(second?.event.payloadJson).toMatchObject({
            messageId: secondAssistant.id,
            causeMessageId: secondUser.id,
            causeText: 'do the second thing',
            causeKind: 'cli'
        })

        const links = store.workGraph.listLinksForEvent('default', second!.event.id)
        expect(links).toEqual(expect.arrayContaining([
            expect.objectContaining({
                fromEventId: second!.event.id,
                toEventId: first!.event.id,
                relationType: 'follows'
            })
        ]))
    })

    it('queued inbound: cause is the unconsumed inbound, not the nearest user before the assistant', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-queued', {}, null, 'default')

        const causing = store.messages.addMessage(session.id, userInbound('start the long turn'))
        store.messages.addMessage(session.id, agentToolRow())
        const queued = store.messages.addMessage(
            session.id,
            userInbound('queued while in flight'),
            'queued-while-in-flight'
        )
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Finished long turn')))

        const first = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)
        expect(first?.event.payloadJson).toMatchObject({
            causeMessageId: causing.id,
            causeText: 'start the long turn'
        })
        expect((first?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(queued.id)

        store.messages.markMessagesInvoked(session.id, ['queued-while-in-flight'], Date.now())
        const secondAssistant = store.messages.addMessage(
            session.id,
            assistantOutput(notifyFooter('Queued turn'))
        )
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: queued.id,
            causeText: 'queued while in flight'
        })
        expect(second?.event.relatedEventId).toBe(first!.event.id)
    })

    it('sticky cause: two summaries with no new inbound reuse the previous cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-sticky', {}, null, 'default')

        const user = store.messages.addMessage(session.id, userInbound('keep going'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('First summary')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)

        const secondAssistant = store.messages.addMessage(
            session.id,
            assistantOutput(notifyFooter('Second summary same turn'))
        )
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)

        expect(second?.event.payloadJson).toMatchObject({
            messageId: secondAssistant.id,
            causeMessageId: user.id,
            causeText: 'keep going',
            causeKind: 'webapp'
        })
        expect(second?.event.relatedEventId).toBe(first!.event.id)
        expect(second?.event.summary).toBe('Second summary same turn')
        expect(first?.event.summary).toBe('First summary')
    })

    it('peer inbound meta.sentFrom counts as cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-peer', {}, null, 'default')

        const peer = store.messages.addMessage(
            session.id,
            userInbound('please take this handoff', 'peer')
        )
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Ack peer')))
        const result = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)

        expect(result?.event.payloadJson).toMatchObject({
            messageId: assistant.id,
            causeMessageId: peer.id,
            causeText: 'please take this handoff',
            causeKind: 'peer'
        })
    })

    it('skips agent-role tool/prose rows when choosing cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-skip-agent', {}, null, 'default')

        const user = store.messages.addMessage(session.id, userInbound('the real prompt'))
        store.messages.addMessage(session.id, agentToolRow())
        store.messages.addMessage(session.id, assistantOutput('intermediate prose, no footer'))
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Done')))

        const result = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)
        expect(result?.event.payloadJson).toMatchObject({
            causeMessageId: user.id,
            causeText: 'the real prompt'
        })
    })

    it('clamps oversized inbound causeText so elevation still inserts', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-bound', {}, null, 'default')
        const fat = 'q'.repeat(WORK_GRAPH_MAX_SUMMARY + 400)
        store.messages.addMessage(session.id, userInbound(fat))
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('ok')))
        const result = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)

        expect(result?.inserted).toBe(true)
        const causeText = (result?.event.payloadJson as { causeText?: string })?.causeText ?? ''
        expect(causeText.length).toBeLessThanOrEqual(WORK_GRAPH_MAX_SUMMARY)
        expect(causeText.startsWith('qq')).toBe(true)
    })

    it('1:1 consume: extra uninvoked queued inbounds wait for later work_ads', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-burst', {}, null, 'default')
        const one = store.messages.addMessage(session.id, userInbound('one: read the file'))
        const two = store.messages.addMessage(session.id, userInbound('two: also fix the typo'), 'burst-two')
        const three = store.messages.addMessage(session.id, userInbound('three: and push'), 'burst-three')
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Drained queue')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.event.payloadJson).toMatchObject({ causeMessageId: one.id })

        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Still first turn')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({ causeMessageId: one.id })

        store.messages.markMessagesInvoked(session.id, ['burst-two'], Date.now())
        const thirdAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Next leftover')))
        const third = ingestNotify(store, session.id, 'default', thirdAssistant.content, thirdAssistant.id)
        expect(third?.event.payloadJson).toMatchObject({ causeMessageId: two.id })
        expect((third?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(three.id)
    })

    it('advances causeSeq past every invoked inbound in the same Claude batch', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-batch', {}, null, 'default')
        const one = store.messages.addMessage(session.id, userInbound('one'), 'batch-1')
        const two = store.messages.addMessage(session.id, userInbound('two'), 'batch-2')
        const three = store.messages.addMessage(session.id, userInbound('three'), 'batch-3')
        store.messages.markMessagesInvoked(session.id, ['batch-1', 'batch-2', 'batch-3'], 1_700_000_111_000)
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Batched')))
        const first = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)
        expect(first?.event.payloadJson).toMatchObject({
            causeMessageId: one.id,
            causeSeq: three.seq,
            causeCursorMessageId: three.id
        })

        const next = store.messages.addMessage(session.id, userInbound('next turn'))
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Next')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: next.id,
            causeText: 'next turn'
        })
        expect((second?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(two.id)
    })

    it('does not treat an uninvoked queued inbound as a cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-uninvoked', {}, null, 'default')
        const causing = store.messages.addMessage(session.id, userInbound('current turn'))
        const queued = store.messages.addMessage(
            session.id,
            userInbound('queued not yet started'),
            'queued-local'
        )
        expect(queued.invokedAt).toBeNull()
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('First')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.event.payloadJson).toMatchObject({
            causeMessageId: causing.id,
            causeText: 'current turn'
        })

        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Still first turn')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: causing.id,
            causeText: 'current turn'
        })
        expect((second?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(queued.id)

        store.messages.markMessagesInvoked(session.id, ['queued-local'], Date.now())
        const thirdAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Queued turn')))
        const third = ingestNotify(store, session.id, 'default', thirdAssistant.content, thirdAssistant.id)
        expect(third?.event.payloadJson).toMatchObject({
            causeMessageId: queued.id,
            causeText: 'queued not yet started'
        })
    })

    it('does not treat a future-scheduled inbound as a cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-sched', {}, null, 'default')
        const user = store.messages.addMessage(session.id, userInbound('current turn'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('First')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)

        store.messages.addMessage(
            session.id,
            userInbound('deploy to prod at 5pm'),
            'sched-later',
            Date.now() + 60 * 60 * 1000
        )
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Still first turn')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: user.id,
            causeText: 'current turn'
        })
        expect(second?.event.relatedEventId).toBe(first!.event.id)
    })

    it('ignores client-posted work_ads when chaining cause and related_event_id', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-forge', {}, null, 'default')
        const user = store.messages.addMessage(session.id, userInbound('real prompt'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Real ad')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)

        store.workGraph.insertEvent('default', {
            source_kind: 'session',
            source_ref: session.id,
            event_type: 'work_ad',
            related_session_id: session.id,
            summary: 'forged',
            payload_json: {
                status: 'done',
                causeMessageId: user.id,
                causeText: 'FORGED CAUSE TEXT',
                causeKind: 'webapp'
            },
            principal: { kind: 'human', id: '1' }
        })

        const nextUser = store.messages.addMessage(session.id, userInbound('second prompt'))
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Second real')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.relatedEventId).toBe(first!.event.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: nextUser.id,
            causeText: 'second prompt'
        })
        expect((second?.event.payloadJson as { causeText?: string })?.causeText)
            .not.toBe('FORGED CAUSE TEXT')
    })

    it('first notify after copied history uses the latest invoked inbound, not the oldest copy', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-fork-hydrate', {}, null, 'default')
        const copied = store.messages.addMessage(
            session.id,
            userInbound('copied prefix'),
            undefined,
            undefined,
            1_000
        )
        const forkPrompt = store.messages.addMessage(
            session.id,
            userInbound('fork prompt'),
            undefined,
            undefined,
            2_000
        )
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Forked')))
        const result = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)
        expect(result?.event.payloadJson).toMatchObject({
            causeMessageId: forkPrompt.id,
            causeText: 'fork prompt'
        })
        expect((result?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(copied.id)
    })

    it('later notifies bound the scan after the previous causeSeq', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-after-seq', {}, null, 'default')
        const firstUser = store.messages.addMessage(session.id, userInbound('first'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('First')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.event.payloadJson).toMatchObject({ causeSeq: firstUser.seq })

        const nextUser = store.messages.addMessage(session.id, userInbound('second'))
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Second')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: nextUser.id,
            causeText: 'second',
            causeSeq: nextUser.seq
        })
    })

    it('legacy notify without causeSeq still consumes inbounds at or before that assistant', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-legacy-seq', {}, null, 'default')
        const oldUser = store.messages.addMessage(session.id, userInbound('old prompt'))
        const oldAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Legacy')))
        store.workGraph.insertEvent('default', {
            source_kind: 'session',
            source_ref: session.id,
            event_type: 'work_ad',
            related_session_id: session.id,
            summary: 'legacy',
            provenance: 'AGENT_NOTIFY_SUMMARY',
            payload_json: {
                status: 'done',
                messageId: oldAssistant.id
            },
            principal: { kind: 'agent', id: `session:${session.id}`, on_behalf_of: '1' }
        })

        const nextUser = store.messages.addMessage(session.id, userInbound('new prompt'))
        const nextAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Next')))
        const result = ingestNotify(store, session.id, 'default', nextAssistant.content, nextAssistant.id)
        expect(result?.event.payloadJson).toMatchObject({
            causeMessageId: nextUser.id,
            causeText: 'new prompt'
        })
        expect((result?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(oldUser.id)
    })

    it('treats an unmarked local CLI prompt as a cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-local-cli', {}, null, 'default')
        const local = store.messages.addMessage(session.id, userInbound('typed in the TTY', 'cli'))
        const assistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Local turn')))
        const result = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)
        expect(result?.event.payloadJson).toMatchObject({
            causeMessageId: local.id,
            causeText: 'typed in the TTY',
            causeKind: 'cli'
        })
    })

    it('skips Claude transcript echoes so the next turn is not attributed to the previous prompt copy', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-echo', {}, null, 'default')

        const web1 = store.messages.addMessage(session.id, userInbound('turn one'))
        store.messages.addMessage(
            session.id,
            userInbound('turn one', 'cli', { isTranscriptEcho: true })
        )
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('One')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.event.payloadJson).toMatchObject({ causeMessageId: web1.id })

        const web2 = store.messages.addMessage(session.id, userInbound('turn two'))
        store.messages.addMessage(
            session.id,
            userInbound('turn two', 'cli', { isTranscriptEcho: true })
        )
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Two')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: web2.id,
            causeText: 'turn two'
        })
    })

    it('still inserts when max-clamped footer fields share the payload with cause', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-cause-budget', {}, null, 'default')
        store.messages.addMessage(session.id, userInbound('prompt'))
        const fat = 'a'.repeat(6_000)
        const assistant = store.messages.addMessage(session.id, assistantOutput(
            `AGENT_NOTIFY_SUMMARY ${JSON.stringify({
                status: 'done',
                summary: 'ok',
                action: fat,
                project: fat,
                agent: fat
            })}`
        ))
        const result = ingestNotify(store, session.id, 'default', assistant.content, assistant.id)
        expect(result?.inserted).toBe(true)
        expect(result?.event.payloadJson).toMatchObject({
            causeText: 'prompt',
            action: fat
        })
    })

    it('preserves notify history across mergeSessions into the surviving id', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, {
            emit: (_event: SyncEvent) => {}
        } as EventPublisher)
        const oldSession = cache.getOrCreateSession(
            'sess-cause-merge-old',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const newSession = cache.getOrCreateSession(
            'sess-cause-merge-new',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        store.messages.addMessage(oldSession.id, userInbound('from the old session'))
        const firstAssistant = store.messages.addMessage(oldSession.id, assistantOutput(notifyFooter('Old turn')))
        const first = ingestNotify(store, oldSession.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.inserted).toBe(true)

        await cache.mergeSessions(oldSession.id, newSession.id, 'default')

        const nextUser = store.messages.addMessage(newSession.id, userInbound('after merge'))
        const nextAssistant = store.messages.addMessage(newSession.id, assistantOutput(notifyFooter('New turn')))
        const second = ingestNotify(store, newSession.id, 'default', nextAssistant.content, nextAssistant.id)

        expect(second?.event.relatedEventId).toBe(first!.event.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: nextUser.id,
            causeText: 'after merge'
        })
        const onSurvivor = store.workGraph.listWorkAdsByRelatedSession('default', newSession.id)
            .map((event) => event.id)
        expect(onSurvivor).toContain(first!.event.id)
        expect(onSurvivor).toContain(second!.event.id)
    })

    it('keeps notify history on the live source after mergeSessionHistory', async () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, {
            emit: (_event: SyncEvent) => {}
        } as EventPublisher)
        const source = cache.getOrCreateSession(
            'sess-cause-hist-src',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const target = cache.getOrCreateSession(
            'sess-cause-hist-tgt',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        const firstUser = store.messages.addMessage(source.id, userInbound('live source prompt'))
        const firstAssistant = store.messages.addMessage(source.id, assistantOutput(notifyFooter('Before history merge')))
        const first = ingestNotify(store, source.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.inserted).toBe(true)

        await cache.mergeSessionHistory(source.id, target.id, 'default', { mergeAgentState: false })

        const nextUser = store.messages.addMessage(source.id, userInbound('still on the live source'))
        const nextAssistant = store.messages.addMessage(source.id, assistantOutput(notifyFooter('After history merge')))
        const second = ingestNotify(store, source.id, 'default', nextAssistant.content, nextAssistant.id)

        expect(second?.event.relatedEventId).toBe(first!.event.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: nextUser.id,
            causeText: 'still on the live source'
        })
        expect((second?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(firstUser.id)
        const onSource = store.workGraph.listWorkAdsByRelatedSession('default', source.id)
            .map((event) => event.id)
        expect(onSource).toContain(first!.event.id)
        expect(onSource).toContain(second!.event.id)
    })

    it('does not re-attribute a prior batch after surviving-session seq-shift', () => {
        const store = new Store(':memory:')
        const surviving = store.sessions.getOrCreateSession('sess-cause-shift-live', {}, null, 'default')
        const incoming = store.sessions.getOrCreateSession('sess-cause-shift-in', {}, null, 'default')

        const one = store.messages.addMessage(surviving.id, userInbound('one'), 'shift-1')
        const two = store.messages.addMessage(surviving.id, userInbound('two'), 'shift-2')
        store.messages.addMessage(surviving.id, userInbound('three'), 'shift-3')
        store.messages.markMessagesInvoked(surviving.id, ['shift-1', 'shift-2', 'shift-3'], 1_700_000_222_000)
        const assistant = store.messages.addMessage(surviving.id, assistantOutput(notifyFooter('Batched')))
        const first = ingestNotify(store, surviving.id, 'default', assistant.content, assistant.id)
        expect(first?.event.payloadJson).toMatchObject({ causeMessageId: one.id })

        store.messages.addMessage(incoming.id, userInbound('history from the other id'))
        store.messages.mergeSessionMessages(incoming.id, surviving.id)

        const secondAssistant = store.messages.addMessage(
            surviving.id,
            assistantOutput(notifyFooter('Sticky after merge'))
        )
        const second = ingestNotify(store, surviving.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: one.id,
            causeText: 'one'
        })
        expect((second?.event.payloadJson as { causeMessageId?: string })?.causeMessageId)
            .not.toBe(two.id)
    })
})

describe('notify cause consumption watermark', () => {
    it('sticky notify advances causeSeq to the assistant seq so the window stays bounded', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-watermark-sticky', {}, null, 'default')

        const user = store.messages.addMessage(session.id, userInbound('the only prompt'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Turn one')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.event.payloadJson).toMatchObject({ causeMessageId: user.id, causeSeq: user.seq })

        // Automation-style follow-ups: every turn ends with a notify footer but
        // no new invoked inbound arrives. The sticky copies must keep the
        // identity but advance the watermark past each assistant turn —
        // otherwise the frozen causeSeq makes every later notify re-read the
        // whole session tail.
        const secondAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Auto step')))
        const second = ingestNotify(store, session.id, 'default', secondAssistant.content, secondAssistant.id)
        expect(second?.event.payloadJson).toMatchObject({
            causeMessageId: user.id,
            causeText: 'the only prompt',
            causeKind: 'webapp',
            causeSeq: secondAssistant.seq
        })

        const thirdAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Auto step two')))
        const third = ingestNotify(store, session.id, 'default', thirdAssistant.content, thirdAssistant.id)
        expect(third?.event.payloadJson).toMatchObject({
            causeMessageId: user.id,
            causeText: 'the only prompt',
            causeSeq: thirdAssistant.seq
        })
        expect((third?.event.payloadJson as { causeSeq?: number })?.causeSeq)
            .toBeGreaterThan((second?.event.payloadJson as { causeSeq?: number })?.causeSeq ?? 0)
    })

    it('sticky chain resumes each load after the previous watermark, not the original inbound', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-watermark-resume', {}, null, 'default')

        const user = store.messages.addMessage(session.id, userInbound('prompt'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('First')))
        ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)

        // Long agent tail without footers, then a sticky notify.
        for (let i = 0; i < 20; i += 1) {
            store.messages.addMessage(session.id, agentToolRow())
        }

        const loadCalls: string[] = []
        const messageStore = store.messages as unknown as {
            getMessagesAfterSeq: (sessionId: string, afterSeq: number) => unknown[]
            getAllMessages: (sessionId: string) => unknown[]
        }
        const realAfterSeq = messageStore.getMessagesAfterSeq.bind(messageStore)
        const realAll = messageStore.getAllMessages.bind(messageStore)
        messageStore.getMessagesAfterSeq = (sessionId, afterSeq) => {
            loadCalls.push(`after:${afterSeq}`)
            return realAfterSeq(sessionId, afterSeq)
        }
        messageStore.getAllMessages = (sessionId) => {
            loadCalls.push('all')
            return realAll(sessionId)
        }

        const stickyAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Sticky')))
        ingestNotify(store, session.id, 'default', stickyAssistant.content, stickyAssistant.id)
        // Sticky notify loads incrementally from the previous cause (the only
        // stamped resume point so far), never the full session.
        expect(loadCalls).toEqual([`after:${user.seq}`])

        const stickyTwo = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Sticky two')))
        ingestNotify(store, session.id, 'default', stickyTwo.content, stickyTwo.id)
        // The next load resumes after the advanced watermark (the previous
        // sticky assistant), not after the original frozen inbound seq.
        expect(loadCalls).toEqual([`after:${user.seq}`, `after:${stickyAssistant.seq}`])
    })

    it('retention-trimmed cursor row still loads incrementally via causeSeq', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-watermark-trimmed', {}, null, 'default')

        const user = store.messages.addMessage(session.id, userInbound('prompt'))
        const firstAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('First')))
        const first = ingestNotify(store, session.id, 'default', firstAssistant.content, firstAssistant.id)
        expect(first?.event.payloadJson).toMatchObject({
            causeMessageId: user.id,
            causeCursorMessageId: user.id
        })

        // Retention trims old rows: the cursor message disappears while the
        // ledger row (and its causeSeq watermark) survives. A dangling cursor
        // id must not degrade the next notify into a full session read.
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => void } }).db.run(
            'DELETE FROM messages WHERE session_id = ? AND seq <= ?',
            session.id,
            user.seq
        )
        expect(store.messages.getSeqById(session.id, user.id)).toBeNull()

        const fullReads = { count: 0 }
        const messageStore = store.messages as unknown as { getAllMessages: (sessionId: string) => unknown[] }
        const realAll = messageStore.getAllMessages.bind(messageStore)
        messageStore.getAllMessages = (sessionId) => {
            fullReads.count += 1
            return realAll(sessionId)
        }

        const nextUser = store.messages.addMessage(session.id, userInbound('after trim'))
        const nextAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('After trim')))
        const next = ingestNotify(store, session.id, 'default', nextAssistant.content, nextAssistant.id)
        expect(next?.event.payloadJson).toMatchObject({ causeMessageId: nextUser.id, causeText: 'after trim' })

        const stickyAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Sticky')))
        const sticky = ingestNotify(store, session.id, 'default', stickyAssistant.content, stickyAssistant.id)
        expect(sticky?.event.payloadJson).toMatchObject({
            causeMessageId: nextUser.id,
            causeSeq: stickyAssistant.seq
        })
        expect(fullReads.count).toBe(0)
    })

    it('legacy row without causeSeq or cursor still full-reads and consumes correctly', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('sess-watermark-legacy', {}, null, 'default')
        const oldUser = store.messages.addMessage(session.id, userInbound('old prompt'))
        const oldAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Legacy')))
        store.workGraph.insertEvent('default', {
            source_kind: 'session',
            source_ref: session.id,
            event_type: 'work_ad',
            related_session_id: session.id,
            summary: 'legacy',
            provenance: 'AGENT_NOTIFY_SUMMARY',
            payload_json: {
                status: 'done',
                messageId: oldAssistant.id,
                causeMessageId: oldUser.id,
                causeText: 'old prompt',
                causeKind: 'webapp'
            },
            principal: { kind: 'agent', id: `session:${session.id}`, on_behalf_of: '1' }
        })

        // No causeSeq and no causeCursorMessageId: the loader must fall back to
        // the full read and still consume the already-attributed inbound.
        const nextUser = store.messages.addMessage(session.id, userInbound('new prompt'))
        const nextAssistant = store.messages.addMessage(session.id, assistantOutput(notifyFooter('Next')))
        const next = ingestNotify(store, session.id, 'default', nextAssistant.content, nextAssistant.id)
        expect(next?.event.payloadJson).toMatchObject({ causeMessageId: nextUser.id, causeText: 'new prompt' })
        expect((next?.event.payloadJson as { causeSeq?: number })?.causeSeq).toBe(nextUser.seq)
    })
})

describe('extractSessionNotifySignal (#1717 blocked session-list chrome)', () => {
    it('ignores a subagent (sidechain) footer', () => {
        // A subagent's footer describes the subagent, not the session. Without
        // this a background subagent's `done` erases the main agent's
        // unanswered blocker, and its `blocked` flags a finished parent.
        const text = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'done', summary: 'subtask finished' })
        const sidechain = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    isSidechain: true,
                    message: { content: [{ type: 'text', text }] }
                }
            }
        }
        expect(extractSessionNotifySignal(sidechain, 1_000)).toBeNull()
    })

    it('ignores a subagent footer carrying parentToolUseId instead', () => {
        const text = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'subtask stuck' })
        const sidechain = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    parentToolUseId: 'toolu_abc123',
                    message: { content: [{ type: 'text', text }] }
                }
            }
        }
        expect(extractSessionNotifySignal(sidechain, 1_000)).toBeNull()
    })

    it('still reads a main-agent footer', () => {
        const text = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        expect(extractSessionNotifySignal(assistantOutput(text), 1_000)?.status).toBe('blocked')
    })

    const ts = 1_700_000_000_000

    it('lowercases the status and prefers action for the note', () => {
        const signal = extractSessionNotifySignal(
            assistantOutput('Stuck.\nAGENT_NOTIFY_SUMMARY {"version":1,"status":"BLOCKED","action":"need prod creds","summary":"cannot deploy"}'),
            ts
        )
        expect(signal).toEqual({
            status: 'blocked',
            at: ts,
            note: 'need prod creds',
            sourceKey: 'need prod creds\ncannot deploy'
        })
    })

    it('findMatchingNotifySummaryInMessages recovers original action+summary by status+at', () => {
        const footer = assistantOutput(
            'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({
                version: 1,
                status: 'blocked',
                action: 'Waiting on acme/app#42',
                summary: 'Rollout also requires production approval'
            })
        )
        const matched = findMatchingNotifySummaryInMessages(
            [
                { content: footer, createdAt: ts - 1 },
                { content: footer, createdAt: ts }
            ],
            { status: 'blocked', at: ts }
        )
        expect(matched).toMatchObject({
            action: 'Waiting on acme/app#42',
            summary: 'Rollout also requires production approval'
        })
        expect(findMatchingNotifySummaryInMessages(
            [{ content: footer, createdAt: ts }],
            { status: 'blocked', at: ts + 1 }
        )).toBeNull()
    })

    it('findMatchingNotifySummaryInMessages fails closed when same-at footers disagree', () => {
        const retained = assistantOutput(
            'AGENT_NOTIFY_SUMMARY '
            + JSON.stringify({
                version: 1,
                status: 'blocked',
                action: 'Waiting on acme/app#41',
                summary: 'Still open'
            })
        )
        const appended = assistantOutput(
            'AGENT_NOTIFY_SUMMARY '
            + JSON.stringify({
                version: 1,
                status: 'blocked',
                action: 'Waiting on acme/app#99',
                summary: 'Already closed elsewhere'
            })
        )
        // No display note → ambiguous originals must not pick the appended row.
        expect(findMatchingNotifySummaryInMessages(
            [
                { content: retained, createdAt: ts },
                { content: appended, createdAt: ts }
            ],
            { status: 'blocked', at: ts }
        )).toBeNull()

        // Stored note narrows to the retained unresolved footer.
        expect(findMatchingNotifySummaryInMessages(
            [
                { content: retained, createdAt: ts },
                { content: appended, createdAt: ts }
            ],
            {
                status: 'blocked',
                at: ts,
                note: 'Waiting on acme/app#41\nStill open'
            }
        )).toMatchObject({
            action: 'Waiting on acme/app#41',
            summary: 'Still open'
        })
    })

    it('findUniqueMatchingNotifyMessageId fails closed when identical same-at rows collide', () => {
        const footer = assistantOutput(
            'AGENT_NOTIFY_SUMMARY '
            + JSON.stringify({
                version: 1,
                status: 'blocked',
                action: 'Waiting on acme/app#42'
            })
        )
        expect(findUniqueMatchingNotifyMessageId(
            [
                { id: 'msg-a', content: footer, createdAt: ts },
                { id: 'msg-b', content: footer, createdAt: ts }
            ],
            { status: 'blocked', at: ts, note: 'Waiting on acme/app#42' }
        )).toBeNull()
    })

    it('findCurrentMatchingNotifyMessageId picks the newest identical same-at row', () => {
        const footer = assistantOutput(
            'AGENT_NOTIFY_SUMMARY '
            + JSON.stringify({
                version: 1,
                status: 'blocked',
                action: 'Waiting on acme/app#42'
            })
        )
        expect(findCurrentMatchingNotifyMessageId(
            [
                { id: 'msg-a', content: footer, createdAt: ts, receivedAt: ts, seq: 1 },
                { id: 'msg-b', content: footer, createdAt: ts, receivedAt: ts, seq: 2 }
            ],
            { status: 'blocked', at: ts, note: 'Waiting on acme/app#42' }
        )).toBe('msg-b')
        expect(findCurrentMatchingNotifyMessageId(
            [
                { id: 'msg-a', content: footer, createdAt: ts, receivedAt: ts, seq: 1 },
                { id: 'msg-b', content: footer, createdAt: ts, receivedAt: ts, seq: 2 }
            ],
            { status: 'blocked', at: ts, note: 'Waiting on acme/app#42' },
            { excludeMessageIds: new Set(['msg-b']) }
        )).toBe('msg-a')
        expect(findCurrentMatchingNotifyMessageId(
            [
                { id: 'msg-a', content: footer, createdAt: ts, receivedAt: ts, seq: 1 },
                { id: 'msg-b', content: footer, createdAt: ts, receivedAt: ts + 5, seq: 2 }
            ],
            { status: 'blocked', at: ts, note: 'Waiting on acme/app#42' },
            { receivedAt: ts }
        )).toBe('msg-a')
        expect(findCurrentMatchingNotifyMessageId(
            [
                { id: 'msg-a', content: footer, createdAt: ts, receivedAt: ts, seq: 1 },
                { id: 'msg-b', content: footer, createdAt: ts, receivedAt: ts, seq: 2 }
            ],
            { status: 'blocked', at: ts, note: 'Waiting on acme/app#42' },
            { receivedAt: ts }
        )).toBeNull()
    })

    it('findMatchingNotifySummaryInMessages admits legacy action-only display notes', () => {
        // Pre-upgrade pickNotifyNote stored action alone even when summary existed.
        const footer = assistantOutput(
            'AGENT_NOTIFY_SUMMARY '
            + JSON.stringify({
                version: 1,
                status: 'blocked',
                action: 'Waiting on acme/app#42',
                summary: 'PR must be merged.'
            })
        )
        expect(findMatchingNotifySummaryInMessages(
            [{ content: footer, createdAt: ts }],
            {
                status: 'blocked',
                at: ts,
                note: 'Waiting on acme/app#42'
            }
        )).toMatchObject({
            action: 'Waiting on acme/app#42',
            summary: 'PR must be merged.'
        })
    })

    it('falls back to summary when the footer carries no action', () => {
        const signal = extractSessionNotifySignal(
            assistantOutput('AGENT_NOTIFY_SUMMARY {"version":1,"status":"stalled","summary":"waiting on review"}'),
            ts
        )
        expect(signal).toEqual({
            status: 'stalled',
            at: ts,
            note: 'waiting on review',
            sourceKey: '\nwaiting on review'
        })
    })

    it('keeps non-blocking statuses but stores no note for them', () => {
        // `done` must still be recorded: it is what clears a stale `blocked`.
        const signal = extractSessionNotifySignal(
            assistantOutput('AGENT_NOTIFY_SUMMARY {"version":1,"status":"done","action":"nothing","summary":"shipped"}'),
            ts
        )
        expect(signal).toEqual({ status: 'done', at: ts, note: null })
    })

    it('ignores user messages and footerless agent prose', () => {
        expect(extractSessionNotifySignal(
            userInbound('AGENT_NOTIFY_SUMMARY {"version":1,"status":"blocked"}'),
            ts
        )).toBeNull()
        expect(extractSessionNotifySignal(assistantOutput('just some prose'), ts)).toBeNull()
    })

    it('ignores a footer with no status', () => {
        expect(extractSessionNotifySignal(
            assistantOutput('AGENT_NOTIFY_SUMMARY {"version":1,"summary":"no status here"}'),
            ts
        )).toBeNull()
    })
})

describe('isOperatorReplyMessage (#1717 backfill boundary)', () => {
    it('recognises a real operator prompt', () => {
        expect(isOperatorReplyMessage(userInbound('unblocked: use the staging key'))).toBe(true)
    })

    it('ignores the Claude transcript echo of that same prompt', () => {
        // The echo replays the prompt as a second role=user row; treating it as
        // a fresh reply would move the backfill boundary past a real footer.
        expect(isOperatorReplyMessage(
            userInbound('unblocked: use the staging key', 'cli', { isTranscriptEcho: true })
        )).toBe(false)
    })

    it('ignores agent output', () => {
        expect(isOperatorReplyMessage(assistantOutput('working on it'))).toBe(false)
    })
})

describe('extractSessionNotifySignal ignores live stream snapshots (#1717)', () => {
    const footer = 'Working.\n\nAGENT_NOTIFY_SUMMARY '
        + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })

    function codexMessage(extra: Record<string, unknown>) {
        return {
            role: 'agent',
            content: { type: 'codex', data: { type: 'message', message: footer, ...extra } }
        }
    }

    it('reads a footer from settled output', () => {
        // Positive control: without it the null assertions below would pass on
        // any content shape this function simply cannot read.
        expect(extractSessionNotifySignal(assistantOutput(footer), 1_000)?.status).toBe('blocked')
    })

    it('reads a footer from a settled codex message', () => {
        // The shape the snapshot case is built from, proving it parses when it
        // is not marked live — so the next test isolates `live`, nothing else.
        expect(extractSessionNotifySignal(codexMessage({}), 1_000)?.status).toBe('blocked')
    })

    it('ignores a live snapshot of a message still being written', () => {
        // A snapshot is a transient cumulative render that the hub sweeps once
        // the message settles. It can end on a valid footer while the settled
        // message goes on to add prose after it and carry no valid footer —
        // and the list kept the status derived from the snapshot, showing the
        // session blocked once thinking ended. The work-graph ingest has
        // skipped these all along; list status now agrees.
        expect(extractSessionNotifySignal(
            codexMessage({ streamSnapshot: true, live: true }), 1_000
        )).toBeNull()
    })

    it('still reads a snapshot-shaped message once it is no longer live', () => {
        // `live` is what marks it transient; a settled row that kept the
        // snapshot shape is the agent's real output and must still count.
        expect(extractSessionNotifySignal(
            codexMessage({ streamSnapshot: true }), 1_000
        )?.status).toBe('blocked')
    })
})

describe('isDeliveredOperatorReply (#1717 what counts as an answer)', () => {
    function reply(overrides: {
        invokedAt?: number | null
        sweptAt?: number | null
        agentDelivered?: number | null
    }) {
        // `in`, not `??`: an explicit null is the case under test here, and
        // `??` would quietly substitute the default for it.
        return {
            content: userInbound('here is the key'),
            scheduledAt: null,
            invokedAt: 'invokedAt' in overrides ? overrides.invokedAt! : 1_000,
            sweptAt: 'sweptAt' in overrides ? overrides.sweptAt! : null,
            agentDelivered: 'agentDelivered' in overrides ? overrides.agentDelivered! : null
        }
    }

    it('counts a prompt the agent was actually handed', () => {
        expect(isDeliveredOperatorReply(reply({}))).toBe(true)
    })

    it('does not count a prompt still sitting in the queue', () => {
        // A null `invokedAt` means the agent never saw it, so treating it as an
        // answer buries a footer nobody replied to.
        expect(isDeliveredOperatorReply(reply({ invokedAt: null }))).toBe(false)
    })

    it('does not count the session-end sweep', () => {
        // The sweep stamps `invokedAt` to unpin the floating bar on rows the
        // runtime never received. Treating that as a delivered reply let a
        // session simply ending answer a blocker nobody replied to.
        expect(isDeliveredOperatorReply(reply({ sweptAt: 1_000 }))).toBe(false)
    })

    it('does not count a row the CLI handled locally', () => {
        // Independent of the sweep check: a slash command the CLI handled
        // itself has `invoked_at` stamped and no sweep marker at all.
        expect(isDeliveredOperatorReply(reply({ agentDelivered: 0 }))).toBe(false)
    })

    it('rejects a swept row on the disposition alone, without the sweep marker', () => {
        // Defence in depth for the case above: the sweep now records
        // `agentDelivered: false` as well, so losing the `sweptAt` comparison
        // would not silently turn session-end into an answer.
        expect(isDeliveredOperatorReply(reply({ sweptAt: null, agentDelivered: 0 }))).toBe(false)
    })

    it('treats a row written before the disposition existed as delivered', () => {
        // NULL is "not recorded", and history already on disk must not be
        // retroactively un-answered by an upgrade.
        expect(isDeliveredOperatorReply(reply({ agentDelivered: null }))).toBe(true)
    })
})

describe('operatorReplyDeliveredAt (#1717 cold-review round 36)', () => {
    it('trusts invokedAt for a confirmed queue delivery even after localId is cleared', () => {
        // A session merge's collision handling clears `local_id` on an
        // older copy while preserving its genuinely hub-stamped
        // `invoked_at` and `agent_delivered`, purely to sever its ack path
        // — nothing to do with whether the hub ever actually saw it.
        // `localId == null` alone cannot tell this apart from a reply
        // typed straight into a local terminal, which never goes through
        // the queue at all.
        const confirmedThenCollisionCleared = {
            createdAt: 1_000,
            receivedAt: 1_000,
            scheduledAt: null,
            invokedAt: 5_000,
            agentDelivered: 1,
            localId: null
        }
        expect(operatorReplyDeliveredAt(confirmedThenCollisionCleared)).toBe(5_000)
    })

    it('falls back to hub arrival for a genuinely local reply that never queued', () => {
        // Positive control: a row that truly never went through the queue
        // has no `agentDelivered` marker at all (never set by
        // markMessagesInvoked), so the fallback to hub arrival time —
        // the only clock comparable to a footer's — still applies.
        const neverQueued = {
            createdAt: 1_000,
            receivedAt: 1_000,
            scheduledAt: null,
            invokedAt: 5_000,
            agentDelivered: null,
            localId: null
        }
        expect(operatorReplyDeliveredAt(neverQueued)).toBe(1_000)
    })

    it('still trusts invokedAt for a row that still has its localId', () => {
        // Unaffected baseline: the ordinary queued-and-delivered case,
        // local id intact.
        const stillQueued = {
            createdAt: 1_000,
            receivedAt: 1_000,
            scheduledAt: null,
            invokedAt: 5_000,
            agentDelivered: 1,
            localId: 'local-1'
        }
        expect(operatorReplyDeliveredAt(stillQueued)).toBe(5_000)
    })
})

describe('buildOperatorUnblockEvent (#1717 posterity record)', () => {
    it('positions the event at the decision time, with the blocker time as detail', () => {
        // The session event log sorts by event time. Stamping a days-old
        // blocker's timestamp filed today's rationale among last week's
        // activity — or outside a recent-events window entirely — so the
        // operator could not find the reason they had just written.
        const decidedAt = 1_700_000_000_000
        const blockedAt = decidedAt - 3 * 86_400_000
        const event = buildOperatorUnblockEvent({
            sessionId: 's1',
            ownerUserId: 7,
            reason: 'handled out of band',
            acknowledgedAt: decidedAt,
            observedAt: blockedAt,
            observedKey: `notify:${blockedAt}`,
            priorNotify: { status: 'blocked', at: blockedAt, note: 'needs a key' }
        })

        expect(event.payload_json).toMatchObject({
            acknowledged_at: decidedAt,
            observed_at: blockedAt,
            blocker_key: `notify:${blockedAt}`,
            prior_at: blockedAt
        })
        // Both are kept: the decision is findable in time order, and what was
        // dismissed is still identifiable.
        const payload = event.payload_json as { acknowledged_at: number; observed_at: number }
        expect(payload.acknowledged_at).not.toBe(payload.observed_at)
    })

    it('records the operator rationale against the session, as a human principal', () => {
        const event = buildOperatorUnblockEvent({
            sessionId: 'sess-1',
            ownerUserId: 42,
            reason: 'handled outside HAPI',
            acknowledgedAt: 1700,
            priorNotify: { status: 'blocked', at: 1000, note: 'needs prod creds' }
        })

        expect(event.event_type).toBe('operator_unblock')
        expect(event.related_session_id).toBe('sess-1')
        expect(event.summary).toBe('handled outside HAPI')
        expect(event.principal).toEqual({ kind: 'human', id: '42' })
        expect(event.payload_json).toEqual({
            reason: 'handled outside HAPI',
            acknowledged_at: 1700,
            // Null here because this call names no observed blocker; the
            // identity is recorded whenever the dialog supplies one.
            blocker_key: null,
            // Likewise null without an observed blocker. When present it is
            // the dismissed blocker's own timestamp, kept as detail so
            // `acknowledged_at` can stay the decision time.
            observed_at: null,
            // The agent's claim travels with the dismissal so a reader can tell
            // "operator disagreed" from "resolved elsewhere".
            prior_status: 'blocked',
            prior_note: 'needs prod creds',
            prior_at: 1000
        })
    })

    it('is valid against the work-graph create schema', () => {
        const event = buildOperatorUnblockEvent({
            sessionId: 'sess-1',
            ownerUserId: 'owner-abc',
            reason: 'not actually blocked',
            acknowledgedAt: 1700,
            priorNotify: null
        })
        expect(WorkGraphEventCreateSchema.safeParse(event).success).toBe(true)
    })

    it('survives an oversized rationale without breaking ledger bounds', () => {
        const event = buildOperatorUnblockEvent({
            sessionId: 'sess-1',
            ownerUserId: 1,
            reason: 'x'.repeat(WORK_GRAPH_MAX_SUMMARY * 2),
            acknowledgedAt: 1,
            priorNotify: null
        })
        expect(WorkGraphEventCreateSchema.safeParse(event).success).toBe(true)
    })

    it('nulls the prior claim when no footer was stored', () => {
        const event = buildOperatorUnblockEvent({
            sessionId: 'sess-1',
            ownerUserId: 1,
            reason: 'abandoning this work',
            acknowledgedAt: 5,
            priorNotify: null
        })
        expect(event.payload_json).toMatchObject({ prior_status: null, prior_note: null, prior_at: null })
    })

    it('records a manual web dismissal as a human principal', () => {
        const web = buildOperatorUnblockEvent({
            sessionId: 'sess-1',
            ownerUserId: 1,
            reason: 'clicked',
            acknowledgedAt: 1,
            priorNotify: null
        })
        expect(web).toMatchObject({
            source_kind: 'operator',
            source_ref: '1',
            provenance: 'hapi-web/session-action-menu',
            principal: { kind: 'human', id: '1' }
        })
    })
})
