/**
 * MessageService.cancelQueuedMessage race scenario tests
 *
 * Race-A: CLI ack returns { removed: true }  → DB DELETE + status='cancelled'
 * Race-B: CLI ack returns { removed: false } → indeterminate + status='busy'
 * Race-C: CLI ack times out (500 ms)         → indeterminate + status='busy'
 * Race-D (CLI offline): no CLI socket in room → immediate DELETE, message-cancelled emit, no ack call
 * Race-E (partial ack): broadcast ack receives err + [{ removed: true }] → DELETE + status='cancelled'
 */
import { describe, expect, it, setSystemTime } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { CANCELLED_BEFORE_ARRIVAL_TTL_MS, MessageService, SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX } from './messageService'
import type { EventPublisher } from './eventPublisher'
import { JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX } from './sessionJobWake'
import { Store } from '../store'
import type { Server } from 'socket.io'
import { SESSION_EXPORT_MESSAGE_LIMIT } from '@hapi/protocol/sessionExport'
import type { Session, SyncEvent } from '@hapi/protocol/types'

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeStore(): Store {
    return new Store(':memory:')
}

function makeSession(store: Store, tag: string) {
    return store.sessions.getOrCreateSession(tag, { path: `/tmp/${tag}` }, null, 'default')
}

function toProtocolSession(session: ReturnType<typeof makeSession>): Session {
    return {
        id: session.id,
        namespace: session.namespace,
        seq: session.seq,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        active: session.active,
        activeAt: session.activeAt ?? session.updatedAt,
        metadata: {
            path: `/tmp/${session.tag ?? session.id}`,
            host: 'localhost'
        },
        metadataVersion: session.metadataVersion,
        agentState: null,
        agentStateVersion: session.agentStateVersion,
        thinking: false,
        thinkingAt: session.updatedAt,
        model: session.model,
        modelReasoningEffort: session.modelReasoningEffort,
        effort: session.effort,
        serviceTier: session.serviceTier,
        permissionMode: 'default',
        collaborationMode: 'default'
    }
}

type AckCallback = (
    err: Error | null,
    responses: Array<{
        removed: boolean
        inFlight?: boolean
        indeterminate?: boolean
        consumed?: boolean
    }>
) => void

function makeIo(onEmit: (ack: AckCallback) => void, socketCount = 1): Server {
    const broadcastRoom = {
        timeout: (_ms: number) => ({
            emit: (_event: string, _data: unknown, callback: AckCallback) => {
                onEmit(callback)
            }
        }),
        emit: () => {}
    }

    // Pre-built set reused on every rooms.get() call (socketCount=0 → undefined)
    const socketSet = socketCount > 0
        ? new Set(Array.from({ length: socketCount }, (_, i) => `socket-${i}`))
        : undefined

    return {
        of: (_ns: string) => ({
            to: (_room: string) => broadcastRoom,
            adapter: { rooms: { get: (_roomName: string) => socketSet } }
        })
    } as unknown as Server
}

function makePublisher() {
    const events: SyncEvent[] = []
    return {
        emit: (event: SyncEvent) => { events.push(event) },
        events
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MessageService goal status filtering', () => {
    it('does not discard or replay an uncertain shared input on a not-found cancellation ACK', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('shared-unknown', { capabilities: { concurrentClients: true } }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'possibly executing' } }, 'shared-q')
        store.messages.setMessagesDeliveryState(session.id, ['shared-q'], 'indeterminate')
        const service = new MessageService(store, makeIo(ack => ack(null, [{ removed: false }])), makePublisher() as unknown as EventPublisher)
        expect(await service.cancelQueuedMessage(session.id, 'shared-q')).toEqual({ status: 'busy', localId: 'shared-q' })
        expect(await service.retryIndeterminateMessage(session.id, 'shared-q')).toEqual({ status: 'retry-unavailable', localId: 'shared-q' })
        expect(store.messages.lookupQueuedMessage(session.id, 'shared-q').status).toBe('indeterminate')
    })
    it('does not discard a shared native queue when the worker is disconnected from the hub', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession('shared-offline', { capabilities: { concurrentClients: true } }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'may be executing' } }, 'shared-q')
        const service = new MessageService(store, makeIo(() => { throw new Error('offline') }, 0), makePublisher() as unknown as EventPublisher)
        expect(await service.cancelQueuedMessage(session.id, 'shared-q')).toEqual({ status: 'busy', localId: 'shared-q' })
        expect(store.messages.lookupQueuedMessage(session.id, 'shared-q').status).toBe('indeterminate')
    })
    function redundantGoalStatusContent(message: string): unknown {
        return {
            role: 'agent',
            content: {
                id: `event-${message}`,
                type: 'event',
                data: { type: 'message', message }
            }
        }
    }

    it('hides stored redundant goal status events but keeps actionable goal messages', () => {
        const store = makeStore()
        const session = makeSession(store, 'goal-status-filter')

        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/goal ship it' } })
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active · 8016 tokens'))
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal blocked'))
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal limited by usage · 8016 tokens'))
        store.messages.addMessage(session.id, redundantGoalStatusContent('No goal to clear'))

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const page = service.getMessagesPage(session.id, { limit: 10, before: null })

        expect(page.messages.map(message => message.content)).toEqual([
            { role: 'user', content: { type: 'text', text: '/goal ship it' } },
            redundantGoalStatusContent('No goal to clear')
        ])
    })

    it('exports chronological visible messages and omits queued user rows', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-visible')

        const first = store.messages.addMessage(session.id, { role: 'user', content: 'Hello' })
        const queued = store.messages.addMessage(session.id, { role: 'user', content: 'Queued' }, 'local-queued')
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active'))
        const hiddenSystem = store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'system', subtype: 'init', uuid: 'sys-init' }
            }
        })
        const second = store.messages.addMessage(session.id, { role: 'agent', content: 'Hi' })

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.messages.map((message) => message.id)).toEqual([first.id, second.id])
        expect(result.payload.messages.some((message) => message.id === queued.id)).toBe(false)
        expect(result.payload.messages.some((message) => message.id === hiddenSystem.id)).toBe(false)
    })

    it('orders invoked scheduled messages by display time, not insertion seq', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-scheduled-order')

        const scheduled = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'Scheduled' } },
            'local-scheduled',
            Date.now() + 60_000
        )
        const normal = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'Normal' } },
            'local-normal'
        )
        store.messages.markMessagesInvoked(session.id, ['local-normal'], 2_000)
        store.messages.markMessagesInvoked(session.id, ['local-scheduled'], 3_000)

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.messages.map((message) => message.id)).toEqual([normal.id, scheduled.id])
    })

    it('warns above the recommended threshold and exports the full history after confirmation', () => {
        const sessionStore = makeStore()
        const session = makeSession(sessionStore, 'session-export-warning')
        const rows = Array.from({ length: SESSION_EXPORT_MESSAGE_LIMIT + 1 }, (_, index) => ({
            id: `message-${index}`,
            sessionId: session.id,
            content: { role: 'user', content: `Message ${index}` },
            createdAt: index + 1,
            seq: index + 1,
            localId: null,
            invokedAt: index + 1,
            scheduledAt: null
        })) as ReturnType<Store['messages']['getAllMessages']>
        const store = {
            messages: { getAllMessages: () => rows },
            scratchlist: { list: () => [] }
        } as unknown as Store

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const warning = service.getSessionExport(session.id, toProtocolSession(session))

        if (warning.type !== 'warning') throw new Error('Expected export warning')
        expect(typeof warning.estimatedBytes).toBe('number')
        expect(warning).toMatchObject({
            type: 'warning',
            count: SESSION_EXPORT_MESSAGE_LIMIT + 1,
            limit: SESSION_EXPORT_MESSAGE_LIMIT
        })

        const confirmed = service.getSessionExport(session.id, toProtocolSession(session), { force: true })
        expect(confirmed.type).toBe('success')
        if (confirmed.type !== 'success') throw new Error('Expected confirmed export')
        expect(confirmed.payload.messages).toHaveLength(SESSION_EXPORT_MESSAGE_LIMIT + 1)
    })

    it('includes scratchlist text and attachment metadata in chronological order (tiann/hapi#1235)', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-scratchlist')

        store.messages.addMessage(session.id, { role: 'user', content: 'Hello' })
        const older = store.scratchlist.create(session.id, 'Park this idea', {
            entryId: 'entry-older',
            createdAt: 1_000,
            attachments: [{
                id: 'att-1',
                filename: 'note.png',
                mimeType: 'image/png',
                size: 42,
                path: 'hapi-hub:scratchlist/att-1'
            }]
        })
        const newer = store.scratchlist.create(session.id, 'Follow up tomorrow', {
            entryId: 'entry-newer',
            createdAt: 2_000
        })
        expect(older.outcome).toBe('created')
        expect(newer.outcome).toBe('created')

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.schemaVersion).toBe(2)
        expect(result.payload.scratchlist).toEqual([
            {
                entryId: 'entry-older',
                text: 'Park this idea',
                createdAt: 1_000,
                updatedAt: expect.any(Number),
                attachments: [{
                    id: 'att-1',
                    filename: 'note.png',
                    mimeType: 'image/png',
                    size: 42,
                    path: 'hapi-hub:scratchlist/att-1'
                }]
            },
            {
                entryId: 'entry-newer',
                text: 'Follow up tomorrow',
                createdAt: 2_000,
                updatedAt: expect.any(Number),
                attachments: []
            }
        ])
    })

    it('emits an empty scratchlist array when the session has no notes', () => {
        const store = makeStore()
        const session = makeSession(store, 'session-export-no-scratchlist')

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const result = service.getSessionExport(session.id, toProtocolSession(session))

        expect(result.type).toBe('success')
        if (result.type !== 'success') throw new Error('Expected success export')
        expect(result.payload.scratchlist).toEqual([])
    })

    it('pages past hidden-only goal status rows', () => {
        const store = makeStore()
        const session = makeSession(store, 'goal-status-pagination')

        const user = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/goal ship it' } })
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active'))

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const latest = service.getMessagesPage(session.id, { limit: 1, before: null })

        expect(latest.messages).toHaveLength(1)
        expect(latest.messages[0]?.id).toBe(user.id)
        expect(latest.page.nextBeforeSeq).toBe(user.seq)
        expect(latest.page.hasMore).toBe(false)
    })

    it('pages past hidden-only goal status rows in position pagination', () => {
        const store = makeStore()
        const session = makeSession(store, 'goal-status-position-pagination')

        const user = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: '/goal ship it' } })
        store.messages.addMessage(session.id, redundantGoalStatusContent('Goal active · 8016 tokens'))

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)
        const latest = service.getMessagesPage(session.id, { limit: 1, before: null })

        expect(latest.messages).toHaveLength(1)
        expect(latest.messages[0]?.id).toBe(user.id)
        expect(latest.page.nextBeforeSeq).toBe(user.seq)
        expect(latest.page.hasMore).toBe(false)
    })
})

describe('MessageService message pagination', () => {
    function makeService(store: Store): MessageService {
        return new MessageService(store, makeIo(() => {}), makePublisher() as any)
    }

    it('returns the latest page with a composite cursor', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-first')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        const second = store.messages.addMessage(session.id, 'second', 'local-second')
        const third = store.messages.addMessage(session.id, 'third', 'local-third')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        store.messages.markMessagesInvoked(session.id, ['local-second'], 2_000)
        store.messages.markMessagesInvoked(session.id, ['local-third'], 3_000)

        const page = makeService(store).getMessagesPage(session.id, { limit: 2, before: null })

        expect(page.messages.map((message) => message.id)).toEqual([second.id, third.id])
        expect(page.page.nextBeforeAt).toBe(2_000)
        expect(page.page.nextBeforeSeq).toBe(second.seq)
        expect(page.page.direction).toBe('latest')
        expect(page.page.epoch).toBe(0)
        expect(page.page.reset).toBe(false)
        expect(page.page.snapshotHeadAt).toBe(3_000)
        expect(page.page.snapshotHeadSeq).toBe(third.seq)
        expect(page.page.hasMore).toBe(true)
        expect(first.id).toBeDefined()
    })

    it('uses the composite cursor for older pages', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-older')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        const second = store.messages.addMessage(session.id, 'second', 'local-second')
        const third = store.messages.addMessage(session.id, 'third', 'local-third')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        store.messages.markMessagesInvoked(session.id, ['local-second'], 2_000)
        store.messages.markMessagesInvoked(session.id, ['local-third'], 3_000)

        const latest = makeService(store).getMessagesPage(session.id, { limit: 2, before: null })
        const older = makeService(store).getMessagesPage(session.id, {
            limit: 2,
            before: { at: latest.page.nextBeforeAt!, seq: latest.page.nextBeforeSeq! }
        })

        expect(older.messages.map((message) => message.id)).toEqual([first.id])
        expect(older.page.nextBeforeAt).toBe(1_000)
        expect(older.page.nextBeforeSeq).toBe(first.seq)
        expect(older.page.direction).toBe('before')
        expect(older.page.hasMore).toBe(false)
        expect(second.id).toBeDefined()
        expect(third.id).toBeDefined()
    })

    it('returns a bounded context around a searched message without scanning the full transcript into the response', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-context')
        const messages = Array.from({ length: 105 }, (_, index) => {
            const message = store.messages.addMessage(session.id, `message-${index}`, `local-${index}`)
            store.messages.markMessagesInvoked(session.id, [`local-${index}`], (index + 1) * 1_000)
            return message
        })
        const target = messages[54]!

        const context = makeService(store).getMessageContext(session.id, target.id)

        expect(context?.targetMessageId).toBe(target.id)
        expect(context?.messages).toHaveLength(41)
        expect(context?.messages[0]?.id).toBe(messages[34]!.id)
        expect(context?.messages.at(-1)?.id).toBe(messages[74]!.id)
        expect(context?.messages.map((message) => message.id)).toContain(target.id)
        expect(context?.page).toMatchObject({
            epoch: 0,
            nextBeforeAt: 35_000,
            nextBeforeSeq: messages[34]!.seq,
            snapshotHeadAt: 105_000,
            snapshotHeadSeq: messages[104]!.seq,
            hasMore: true
        })

        const otherSession = makeSession(store, 'page-context-other')
        expect(makeService(store).getMessageContext(otherSession.id, target.id)).toBeNull()
    })

    it('resolves a pending tool-call anchor to the stored message that contains it', () => {
        const store = makeStore()
        const session = makeSession(store, 'tool-call-context')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'before' } }, 'before')
        const target = store.messages.addMessage(session.id, {
            role: 'agent',
            content: [{
                type: 'tool-call',
                id: 'call-question',
                name: 'request_user_input',
                input: { questions: [{ id: 'choice', question: 'Pick one' }] },
                description: null,
                uuid: 'agent-message',
                parentUUID: null,
            }],
        }, 'target')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'after' } }, 'after')

        const context = makeService(store).getMessageContext(session.id, 'tool-call:call-question')

        expect(context?.targetMessageId).toBe(target.id)
        expect(context?.messages.map(message => message.id)).toContain(target.id)
    })

    it('resolves a Claude tool_use anchor to its stored message', () => {
        const store = makeStore()
        const session = makeSession(store, 'claude-tool-use-context')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'before' } }, 'before')
        const target = store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'tool_use',
                            id: 'call-claude-question',
                            name: 'AskUserQuestion',
                            input: { questions: [{ id: 'choice', question: 'Pick one' }] }
                        }]
                    }
                }
            }
        }, 'target')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'after' } }, 'after')

        const context = makeService(store).getMessageContext(session.id, 'tool-call:call-claude-question')

        expect(context?.targetMessageId).toBe(target.id)
        expect(context?.messages.map(message => message.id)).toContain(target.id)
    })
    it('includes pending local messages without changing the context pagination cursor', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-context-pending')
        const messages = Array.from({ length: 105 }, (_, index) => {
            const message = store.messages.addMessage(session.id, `message-${index}`, `local-${index}`)
            store.messages.markMessagesInvoked(session.id, [`local-${index}`], (index + 1) * 1_000)
            return message
        })
        const target = messages[54]!
        const immediate = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'pending immediate' } },
            'pending-immediate'
        )
        const scheduled = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'pending scheduled' } },
            'pending-scheduled',
            Date.now() + 60_000
        )

        const context = makeService(store).getMessageContext(session.id, target.id)

        expect(context?.messages.map((message) => message.id)).toEqual(expect.arrayContaining([
            immediate.id,
            scheduled.id,
            target.id
        ]))
        expect(context?.page).toMatchObject({
            nextBeforeAt: 35_000,
            nextBeforeSeq: messages[34]!.seq
        })
    })

    it('breaks equal timestamp ties by seq', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-tie')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        const second = store.messages.addMessage(session.id, 'second', 'local-second')
        const third = store.messages.addMessage(session.id, 'third', 'local-third')
        store.messages.markMessagesInvoked(session.id, ['local-first', 'local-second', 'local-third'], 1_000)

        const latest = makeService(store).getMessagesPage(session.id, { limit: 2, before: null })
        const older = makeService(store).getMessagesPage(session.id, {
            limit: 2,
            before: { at: latest.page.nextBeforeAt!, seq: latest.page.nextBeforeSeq! }
        })

        expect(latest.messages.map((message) => message.id)).toEqual([second.id, third.id])
        expect(latest.page.nextBeforeAt).toBe(1_000)
        expect(latest.page.nextBeforeSeq).toBe(second.seq)
        expect(older.messages.map((message) => message.id)).toEqual([first.id])
    })

    it('orders scheduled queued messages by their display position without changing the cursor', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-scheduled')
        const scheduled = store.messages.addMessage(session.id, 'scheduled', 'local-scheduled', Date.now() + 60_000)
        const invoked = store.messages.addMessage(session.id, 'invoked', 'local-invoked')
        store.messages.markMessagesInvoked(session.id, ['local-invoked'], scheduled.createdAt + 1_000)

        const page = makeService(store).getMessagesPage(session.id, { limit: 1, before: null })

        expect(page.messages.map((message) => message.id)).toEqual([scheduled.id, invoked.id])
        expect(page.page.nextBeforeAt).toBe(scheduled.createdAt + 1_000)
        expect(page.page.nextBeforeSeq).toBe(invoked.seq)
        expect(page.page.hasMore).toBe(true)
    })

    it('pages forward to a fixed snapshot head', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-after')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        const second = store.messages.addMessage(session.id, 'second', 'local-second')
        const third = store.messages.addMessage(session.id, 'third', 'local-third')
        const fourth = store.messages.addMessage(session.id, 'fourth', 'local-fourth')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        store.messages.markMessagesInvoked(session.id, ['local-second'], 2_000)
        store.messages.markMessagesInvoked(session.id, ['local-third'], 3_000)
        store.messages.markMessagesInvoked(session.id, ['local-fourth'], 4_000)

        const service = makeService(store)
        const firstDelta = service.getMessagesPage(session.id, {
            limit: 1,
            after: { at: 1_000, seq: first.seq },
            epoch: 0
        })

        expect(firstDelta.messages.map((message) => message.id)).toEqual([second.id])
        expect(firstDelta.page).toMatchObject({
            direction: 'after',
            nextAfterAt: 2_000,
            nextAfterSeq: second.seq,
            snapshotHeadAt: 4_000,
            snapshotHeadSeq: fourth.seq,
            hasMore: true,
            reset: false
        })

        const fifth = store.messages.addMessage(session.id, 'fifth', 'local-fifth')
        store.messages.markMessagesInvoked(session.id, ['local-fifth'], 5_000)

        const secondDelta = service.getMessagesPage(session.id, {
            limit: 10,
            after: { at: firstDelta.page.nextAfterAt!, seq: firstDelta.page.nextAfterSeq! },
            until: { at: firstDelta.page.snapshotHeadAt!, seq: firstDelta.page.snapshotHeadSeq! },
            epoch: firstDelta.page.epoch
        })

        expect(secondDelta.messages.map((message) => message.id)).toEqual([third.id, fourth.id])
        expect(secondDelta.page.hasMore).toBe(false)
        expect(secondDelta.messages.some((message) => message.id === fifth.id)).toBe(false)
    })

    it('completes a fixed snapshot when no raw row remains before its head', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-after-empty-snapshot-gap')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        const latest = store.messages.addMessage(session.id, 'latest', 'local-latest')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        store.messages.markMessagesInvoked(session.id, ['local-latest'], 4_000)

        const response = makeService(store).getMessagesPage(session.id, {
            limit: 10,
            after: { at: 2_000, seq: first.seq },
            until: { at: 3_000, seq: latest.seq },
            epoch: 0
        })

        expect(response.messages).toEqual([])
        expect(response.page).toMatchObject({
            direction: 'after',
            nextAfterAt: 3_000,
            nextAfterSeq: latest.seq,
            snapshotHeadAt: 3_000,
            snapshotHeadSeq: latest.seq,
            hasMore: false
        })
    })

    it('returns a reset latest page when the structural epoch changed', () => {
        const store = makeStore()
        const session = makeSession(store, 'page-after-reset')
        const first = store.messages.addMessage(session.id, 'first', 'local-first')
        store.messages.markMessagesInvoked(session.id, ['local-first'], 1_000)
        const queued = store.messages.addMessage(session.id, 'queued', 'local-queued')
        store.messages.cancelQueuedMessage(session.id, queued.id)

        const response = makeService(store).getMessagesPage(session.id, {
            limit: 10,
            after: { at: 1_000, seq: first.seq },
            epoch: 0
        })

        expect(response.page.direction).toBe('latest')
        expect(response.page.reset).toBe(true)
        expect(response.page.epoch).toBe(1)
        expect(response.messages.map((message) => message.id)).toEqual([first.id])
    })
})

describe('MessageService.getQueuedState', () => {
    it('returns requested queued and invoked local IDs from the requested session', () => {
        const store = makeStore()
        const session = makeSession(store, 'queued-state')
        const otherSession = makeSession(store, 'queued-state-other')
        store.messages.addMessage(session.id, 'queued', 'local-queued')
        store.messages.addMessage(session.id, 'invoked', 'local-invoked')
        store.messages.addMessage(
            session.id,
            'future scheduled',
            'local-future',
            Date.now() + 60_000
        )
        store.messages.addMessage(otherSession.id, 'other session', 'local-other')
        store.messages.markMessagesInvoked(session.id, ['local-invoked'], 1_000)

        const service = new MessageService(store, makeIo(() => {}), makePublisher() as any)

        expect(service.getQueuedState(session.id, [
            'local-queued',
            'local-invoked',
            'local-absent',
            'local-future',
            'local-other'
        ])).toEqual({
            queuedLocalIds: ['local-queued', 'local-future'],
            indeterminateLocalIds: [],
            invokedLocalMessages: [{ localId: 'local-invoked', invokedAt: 1_000 }]
        })
        expect(service.getQueuedState(session.id, [])).toEqual({
            queuedLocalIds: [],
            indeterminateLocalIds: [],
            invokedLocalMessages: []
        })
    })
})

describe('MessageService.cancelQueuedMessage race scenarios', () => {
    describe('indeterminate cancel recheck', () => {
        it('returns invoked when consumption wins during the cancel ACK wait', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-indeterminate-cancel')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-indeterminate-cancel'
            )
            store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
            const publisher = makePublisher()
            const io = makeIo((callback) => {
                store.messages.markMessagesInvoked(session.id, [msg.localId!], 2_000)
                callback(null, [{ removed: false }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('invoked')
            expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(false)
            // Nor is a cancel remembered for it: the message was sent after all. One remembered here would
            // turn away a later attempt of it as cancelled before its arrival, and the page that sent that
            // attempt would drop its row.
            expect(service.wasCancelledBeforeArrival(session.id, 'local-indeterminate-cancel')).toBe(false)
            const later = await service.sendMessage(session.id, { text: 'hello', localId: 'local-indeterminate-cancel' })
            expect(later.cancelledBeforeArrival).toBeUndefined()
        })
    })

    describe('indeterminate explicit cancel', () => {
        /** A row the hub holds as indeterminate, and a service whose CLI answers as told. */
        function heldRow(tag: string, onEmit: Parameters<typeof makeIo>[0]) {
            const store = makeStore()
            const session = makeSession(store, tag)
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'held' } },
                `local-${tag}`
            )
            store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
            const publisher = makePublisher()
            const makeService = () => new MessageService(store, makeIo(onEmit), publisher as any)
            return { store, session, msg, publisher, makeService }
        }

        it('is left alone by a request the page makes on its own: the CLI cannot say, and the row stands for the user to resolve', async () => {
            // Asked as it was the first time, the CLI again has no answer that proves anything. A tap of the
            // user's own settles the row by that; a request of the page's own does not, or a cancel the user
            // never confirmed would be reported as final while the agent may have had the message.
            const { store, session, msg, publisher, makeService } = heldRow('held-automatic', (callback) => { callback(null, [{ removed: false }]) })
            expect(await makeService().cancelQueuedMessage(session.id, msg.id, { automatic: true })).toEqual({ status: 'busy', localId: msg.localId! })
            expect(store.messages.lookupQueuedMessage(session.id, msg.id).status).toBe('indeterminate')
            expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(false)
            // The user's own tap resolves it, as before.
            expect(await makeService().cancelQueuedMessage(session.id, msg.id)).toEqual({ status: 'cancelled', localId: msg.localId! })
            expect(store.messages.lookupQueuedMessage(session.id, msg.id)).toEqual({ status: 'absent' })
        })

        it('and is settled by such a request when the CLI does say: removed, it is cancelled; consumed, it was taken', async () => {
            const removed = heldRow('held-automatic-removed', (callback) => { callback(null, [{ removed: true }]) })
            expect(await removed.makeService().cancelQueuedMessage(removed.session.id, removed.msg.id, { automatic: true })).toEqual({ status: 'cancelled', localId: removed.msg.localId })
            expect(removed.store.messages.lookupQueuedMessage(removed.session.id, removed.msg.id)).toEqual({ status: 'absent' })
            const consumed = heldRow('held-automatic-consumed', (callback) => { callback(null, [{ removed: false, consumed: true }]) })
            expect((await consumed.makeService().cancelQueuedMessage(consumed.session.id, consumed.msg.id, { automatic: true })).status).toBe('invoked')
        })

        it('releases and deletes a held reservation after confirmed removal', async () => {
            const store = makeStore()
            const session = makeSession(store, 'indeterminate-cancel')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'discard' } },
                'local-indeterminate'
            )
            store.messages.markMessagesIndeterminate(session.id, [msg.localId!])
            const publisher = makePublisher()
            const service = new MessageService(store, makeIo((callback) => {
                callback(null, [{ removed: true }])
            }), publisher as any)

            const result = await service.cancelQueuedMessage(session.id, msg.id)
            expect(result).toEqual({ status: 'cancelled', localId: 'local-indeterminate' })
            expect(store.messages.lookupQueuedMessage(session.id, msg.id)).toEqual({ status: 'absent' })
            expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(true)
        })
    })

    describe('Race-A: CLI ack removed:true → DELETE + status=cancelled', () => {
        it('returns cancelled and emits message-cancelled SSE after CLI confirms removal', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-a')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-a'
            )

            const publisher = makePublisher()
            const io = makeIo((callback) => {
                // CLI confirms it removed the item
                callback(null, [{ removed: true }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('cancelled')

            // Row must be gone from the DB
            const remaining = store.messages.getUninvokedLocalMessages(session.id)
            expect(remaining).toHaveLength(0)

            // message-cancelled SSE must have been broadcast
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeDefined()

            // No messages-consumed for cancelled path (row is deleted, not invoked)
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
        })
    })

    describe('Race-B: CLI ack removed:false is ambiguous → indeterminate + status=busy', () => {
        it('does not claim delivery when the CLI cannot find the item', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-b')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-b'
            )

            const publisher = makePublisher()
            const io = makeIo((callback) => {
                // Not found does not distinguish a reservation from consumption.
                callback(null, [{ removed: false }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result).toEqual({ status: 'busy', localId: 'local-b' })

            // The durable row remains held and is never presented as sent.
            const rows = store.messages.getMessages(session.id)
            const row = rows.find(r => r.id === msg.id)
            expect(row).toBeDefined()
            expect(row!.invokedAt).toBeNull()
            expect(row!.deliveryState).toBe('indeterminate')

            // No message-cancelled SSE should have been emitted
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeUndefined()

            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
            const held = publisher.events.find(e => e.type === 'messages-indeterminate')
            expect(held).toBeDefined()
        })
    })

    describe('Race-C: CLI ack timeout → indeterminate + status=busy', () => {
        it('does not claim delivery when the CLI does not respond', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-c')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-c'
            )

            const publisher = makePublisher()
            const io = makeIo((callback) => {
                // Simulate timeout: socket.io passes an error as first arg
                callback(new Error('operation has timed out'), [])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result).toEqual({ status: 'busy', localId: 'local-c' })

            // Row remains held without invoked_at.
            const rows = store.messages.getMessages(session.id)
            const row = rows.find(r => r.id === msg.id)
            expect(row).toBeDefined()
            expect(row!.invokedAt).toBeNull()
            expect(row!.deliveryState).toBe('indeterminate')

            // No message-cancelled SSE
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeUndefined()

            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
            const held = publisher.events.find(e => e.type === 'messages-indeterminate')
            expect(held).toBeDefined()
        })
    })

    describe('positive consumed ACK', () => {
        it('returns invoked only when the CLI explicitly confirms consumption', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-consumed')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-consumed'
            )
            const publisher = makePublisher()
            const io = makeIo((callback) => {
                callback(null, [{ removed: false, consumed: true }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('invoked')
            if (result.status === 'invoked') {
                expect(result.message.localId).toBe('local-consumed')
                expect(result.message.invokedAt).not.toBeNull()
            }
            expect(publisher.events.filter(e => e.type === 'messages-consumed')).toHaveLength(1)
        })
    })

    describe('Race-D: CLI offline (room socket count === 0) → immediate DELETE, no ack', () => {
        it('returns cancelled and emits message-cancelled without calling ack when no CLI socket is connected', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-d-offline')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-offline'
            )

            let ackCalled = false
            // socketCount=0 → adapter.rooms.get() returns undefined → cliCount = 0
            const io = makeIo(() => { ackCalled = true }, 0)
            const publisher = makePublisher()

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            // Hub must return cancelled immediately
            expect(result.status).toBe('cancelled')

            // CLI ack must NOT have been called
            expect(ackCalled).toBe(false)

            // Row must be gone from the DB (immediate DELETE)
            const remaining = store.messages.getUninvokedLocalMessages(session.id)
            expect(remaining).toHaveLength(0)

            // message-cancelled SSE must have been emitted with localId
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeDefined()
            if (cancelled?.type === 'message-cancelled') {
                expect(cancelled.localId).toBe('local-offline')
            }

            // No messages-consumed (row was deleted, not invoked)
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)

            // No invoked_at stamped (row deleted, not marked invoked)
            const rows = store.messages.getMessages(session.id)
            expect(rows.find(r => r.id === msg.id)).toBeUndefined()
        })
    })

    describe('existing store-level invoked guard (DB first-write-wins) still respected', () => {
        it('returns invoked without contacting CLI when DB row already has invoked_at', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-d-already-invoked')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-d'
            )

            // DB row was already marked invoked (e.g. by a concurrent messages-consumed)
            const invokedAt = Date.now()
            store.messages.markMessagesInvoked(session.id, ['local-d'], invokedAt)

            let cliContacted = false
            const io = makeIo(() => { cliContacted = true })
            const publisher = makePublisher()

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            expect(result.status).toBe('invoked')
            // CLI must NOT have been contacted — DB guard should short-circuit before ack
            expect(cliContacted).toBe(false)

            if (result.status === 'invoked') {
                expect(result.message.invokedAt).toBe(invokedAt)
            }

            // DB guard path: messages-consumed was already published by the prior
            // messages-consumed flow that set invoked_at.  No additional emit here.
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
        })
    })

    describe('Race-E: partial ack — broadcast callback receives err + [{ removed: true }]', () => {
        it('returns cancelled and deletes row when at least one socket acked removal, even if err is set', async () => {
            const store = makeStore()
            const session = makeSession(store, 'race-e')
            const msg = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'hello' } },
                'local-e'
            )

            const publisher = makePublisher()
            // Reconnect-overlap scenario: one socket timed out (err set by Socket.IO),
            // but the live socket confirmed removal in responses.
            const io = makeIo((callback) => {
                callback(new Error('operation has timed out'), [{ removed: true }])
            })

            const service = new MessageService(store, io, publisher as any)
            const result = await service.cancelQueuedMessage(session.id, msg.id)

            // The live socket's ack must win — cancel is confirmed
            expect(result.status).toBe('cancelled')

            // Row must be deleted
            const remaining = store.messages.getUninvokedLocalMessages(session.id)
            expect(remaining).toHaveLength(0)

            // message-cancelled SSE must have been emitted
            const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
            expect(cancelled).toBeDefined()

            // No messages-consumed (row deleted, not invoked)
            const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
            expect(consumedCount).toBe(0)
        })
    })
})

// ---------------------------------------------------------------------------
// #1 cancel × scheduled mature race (expected behavior documentation)
// ---------------------------------------------------------------------------

describe('MessageService — cancel × mature race (scheduled messages)', () => {
    // The 5-second mature tick widens the cancel race window for scheduled
    // messages compared to immediately-queued ones. When mature fires first,
    // a later not-found cancel ACK is ambiguous and must not claim delivery.
    it('holds a mature message as indeterminate after an ambiguous cancel ACK', async () => {
        const store = makeStore()
        const session = makeSession(store, 'race-sched-mature')
        const publisher = makePublisher()

        const now = Date.now()
        const past = now - 1000
        // Add a scheduled message that is already mature
        const msg = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'sched' } },
            'local-sched-race',
            past
        )

        // Simulate: mature tick already emitted to CLI, CLI shifted the item.
        // Cancel arrives and CLI returns not-found (item already shift()-ed).
        const io = makeIo((callback) => {
            // CLI cannot remove — it already shift()-ed (mature tick beat the cancel)
            callback(null, [{ removed: false }])
        })

        const service = new MessageService(store, io, publisher as any)
        // Simulate the mature tick firing first (CLI now has the item)
        // Then cancel arrives — CLI says not-found
        const result = await service.cancelQueuedMessage(session.id, msg.id)

        expect(result).toEqual({ status: 'busy', localId: 'local-sched-race' })

        const held = store.messages.lookupQueuedMessage(session.id, msg.id)
        expect(held.status).toBe('indeterminate')
        expect(publisher.events.some(e => e.type === 'messages-consumed')).toBe(false)
        expect(publisher.events.some(e => e.type === 'messages-indeterminate')).toBe(true)
    })
})

// ---------------------------------------------------------------------------
// #1 cancel of future-scheduled message: must DELETE (not invoke)
// ---------------------------------------------------------------------------

describe('MessageService.cancelQueuedMessage — future-scheduled message', () => {
    // A future-scheduled message was never emitted to the CLI.
    // When the user clicks X, the hub contacts the CLI (room has sockets) and
    // CLI responds not-found — because the message was never there.
    // The hub MUST treat this as a clean delete (status='cancelled'), NOT as
    // "CLI already consumed it" (which would stamp invoked_at).
    it('cancel of future-scheduled msg with CLI online returns cancelled (not invoked)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'cancel-future-sched')
        const publisher = makePublisher()

        const futureMs = Date.now() + 60_000
        const msg = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'scheduled future' } },
            'local-future-cancel',
            futureMs
        )

        // CLI responds not-found: the message was never emitted there
        let ackCalled = false
        const io = makeIo((callback) => {
            ackCalled = true
            callback(null, [{ removed: false }])
        }, 1) // 1 CLI socket online

        const service = new MessageService(store, io, publisher as any)
        const result = await service.cancelQueuedMessage(session.id, msg.id)

        // Future-scheduled cancel must succeed as 'cancelled', not 'invoked'
        expect(result.status).toBe('cancelled')

        // Row must be gone from DB (not just invoked_at stamped)
        const rows = store.messages.getMessages(session.id)
        const remaining = rows.find(r => r.id === msg.id)
        expect(remaining).toBeUndefined()

        // message-cancelled SSE must be emitted
        const cancelled = publisher.events.find(e => e.type === 'message-cancelled')
        expect(cancelled).toBeDefined()

        // messages-consumed (invoked path) must NOT be emitted
        const consumedCount = publisher.events.filter(e => e.type === 'messages-consumed').length
        expect(consumedCount).toBe(0)

        // invoked_at must never have been stamped (row deleted)
        // (row is gone, so we just verify the cancel result is not invoked)
        expect(result.status).not.toBe('invoked')

        // Short-circuit must have bypassed the CLI ack round-trip entirely.
        // ackCalled being false proves the future-scheduled path deleted the row
        // without ever contacting the CLI.
        expect(ackCalled).toBe(false)
    })

    it('cancel of future-scheduled msg when CLI offline also returns cancelled', async () => {
        const store = makeStore()
        const session = makeSession(store, 'cancel-future-sched-offline')
        const publisher = makePublisher()

        const futureMs = Date.now() + 60_000
        const msg = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'future offline' } },
            'local-future-offline',
            futureMs
        )

        let ackCalled = false
        const io = makeIo(() => { ackCalled = true }, 0) // CLI offline

        const service = new MessageService(store, io, publisher as any)
        const result = await service.cancelQueuedMessage(session.id, msg.id)

        expect(result.status).toBe('cancelled')
        expect(ackCalled).toBe(false)

        // Row must be deleted
        const rows = store.messages.getMessages(session.id)
        expect(rows.find(r => r.id === msg.id)).toBeUndefined()
    })
})

// ---------------------------------------------------------------------------
// sendMessage with scheduledAt
// ---------------------------------------------------------------------------

describe('MessageService.sendMessage with scheduledAt', () => {
    function makeNoopIo(): Server {
        let emittedUpdates: unknown[] = []
        return {
            of: (_ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => { emittedUpdates.push(data) },
                    timeout: (_ms: number) => ({
                        emit: () => {}
                    })
                }),
                adapter: { rooms: { get: () => undefined } }
            }),
            _emittedUpdates: emittedUpdates
        } as unknown as Server
    }

    it('future scheduledAt: stores message with scheduledAt, does NOT emit to /cli', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-future')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const futureMs = Date.now() + 60_000

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, {
            text: 'hello future',
            localId: 'local-sched',
            scheduledAt: futureMs
        })

        // DB must have the message with scheduledAt set
        const msgs = store.messages.getUninvokedLocalMessages(session.id)
        expect(msgs).toHaveLength(1)
        expect(msgs[0].scheduledAt).toBe(futureMs)

        // CLI must NOT receive the message yet (future scheduled)
        expect(cliEmitted).toHaveLength(0)

        // Web SSE must still receive message-received so the bar renders
        const received = publisher.events.find(e => e.type === 'message-received')
        expect(received).toBeDefined()
    })

    it('null scheduledAt: immediate send, emits to /cli normally', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-null')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, { text: 'immediate', localId: 'local-imm' })

        // CLI must receive the message immediately
        expect(cliEmitted).toHaveLength(1)

        // scheduledAt must be null in DB
        const msgs = store.messages.getMessages(session.id)
        expect(msgs[0].scheduledAt).toBeNull()
    })

    it('mints a localId for senders that omit one so the agent echo dedupes', async () => {
        const store = makeStore()
        const session = makeSession(store, 'no-local-id')
        const publisher = makePublisher()

        const cliEmitted: Array<{ body: { message: { localId: string | null } } }> = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data as typeof cliEmitted[number])
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, { text: 'peer ping' })
        await service.sendMessage(session.id, { text: 'peer ping' })

        const [first, second] = cliEmitted.map((update) => update.body.message.localId)
        expect(first).toEqual(expect.any(String))
        expect(second).toEqual(expect.any(String))
        expect(second).not.toBe(first)

        // Shared Codex echoes the user turn back under the id it received.
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'peer ping' }, meta: { sentFrom: 'cli' } }, first!)
        expect(store.messages.getMessages(session.id)).toHaveLength(2)
    })

    it('past scheduledAt (already mature): emits to /cli immediately', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-past')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        const pastMs = Date.now() - 5_000

        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, {
            text: 'past scheduled',
            localId: 'local-past',
            scheduledAt: pastMs
        })

        // Past scheduled_at is already mature → emit to CLI immediately
        expect(cliEmitted).toHaveLength(1)
    })

    // #11 TOCTOU: isFutureScheduled must use Date.now() at check time, not the
    // pre-addMessage `now` capture, to avoid a double-emit race window.
    it('#11 TOCTOU: scheduledAt exactly equal to Date.now() is treated as mature (not future)', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-toctou')
        const publisher = makePublisher()

        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server

        // Use a scheduledAt in the past to simulate TOCTOU: addMessage inserts
        // a row, then the post-insert check should use a fresh Date.now() which
        // is >= scheduledAt, treating it as mature and emitting to CLI.
        const scheduledAt = Date.now() - 1
        const service = new MessageService(store, io, publisher as any)
        await service.sendMessage(session.id, {
            text: 'toctou',
            localId: 'local-toctou',
            scheduledAt
        })

        // scheduledAt is in the past at emit-check time → must emit to CLI
        expect(cliEmitted).toHaveLength(1)
    })

    // Defence-in-depth: REST already rejects scheduledAt + attachments at the
    // Zod layer, but non-REST callers (Telegram bot, MCP, internal) reach
    // sendMessage directly and must hit the same invariant — otherwise the CLI
    // session's upload directory could be purged before the mature emit lands,
    // leaving @path attachment references pointing at deleted files.
    it('rejects sendMessage when scheduledAt is set and attachments are non-empty', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-with-attachments')
        const publisher = makePublisher()
        const service = new MessageService(store, makeNoopIo(), publisher as any)

        const futureMs = Date.now() + 60_000
        await expect(
            service.sendMessage(session.id, {
                text: 'hello',
                localId: 'local-att',
                scheduledAt: futureMs,
                attachments: [{
                    id: 'att-1',
                    filename: 'a.png',
                    mimeType: 'image/png',
                    size: 10,
                    path: '/tmp/a.png'
                }]
            })
        ).rejects.toThrow(/scheduled messages with attachments/)

        // Row must NOT have been inserted (throw is the first statement).
        const msgs = store.messages.getUninvokedLocalMessages(session.id)
        expect(msgs).toHaveLength(0)
    })

    it('accepts sendMessage with scheduledAt and an empty attachments array', async () => {
        const store = makeStore()
        const session = makeSession(store, 'sched-empty-attachments')
        const publisher = makePublisher()
        const service = new MessageService(store, makeNoopIo(), publisher as any)

        const futureMs = Date.now() + 60_000
        await service.sendMessage(session.id, {
            text: 'hello',
            localId: 'local-att-2',
            scheduledAt: futureMs,
            attachments: []
        })

        const msgs = store.messages.getUninvokedLocalMessages(session.id)
        expect(msgs).toHaveLength(1)
    })
})

describe('MessageService.sendMessage deliveryMode', () => {
    function makeTrackingIo(): { io: Server; cliEmitted: unknown[] } {
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        return { io, cliEmitted }
    }

    it('skips the OpenCode delivery-gate scan when heartbeat replay has no queued messages', () => {
        const store = makeStore()
        const session = makeSession(store, 'empty-heartbeat-replay')
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)
        const originalGateCheck = store.isOpenCodeClearDeliveryGated.bind(store)
        let gateChecks = 0
        store.isOpenCodeClearDeliveryGated = (sessionId: string) => {
            gateChecks += 1
            return originalGateCheck(sessionId)
        }

        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(gateChecks).toBe(0)
    })

    it('persists Pi steer provenance but downgrades every deferred CLI delivery to queue', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-pi',
            { path: '/tmp/delivery-mode-pi', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, publisher as any)

        await service.sendMessage(session.id, {
            text: 'steer this Pi turn',
            localId: 'pi-steer',
            deliveryMode: 'steer'
        })

        const stored = store.messages.getUninvokedLocalMessages(session.id)
        expect(stored).toHaveLength(1)
        expect(stored[0]?.content).toMatchObject({
            role: 'user',
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
        expect(cliEmitted).toHaveLength(1)
        expect(cliEmitted[0]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'steer' } } } }
        })

        expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(2)
        expect(cliEmitted[1]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })

        const backfill = service.getDeliverableMessagesAfter(session.id, {
            afterSeq: 0,
            limit: 10,
            now: Date.now()
        })
        expect(backfill).toHaveLength(1)
        expect(backfill[0]?.content).toMatchObject({ meta: { deliveryMode: 'queue' } })

        expect(service.releaseDeliverableQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(3)
        expect(cliEmitted[2]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })

        // Deferred delivery is a view transformation only. The database keeps
        // the original provenance for Web display and diagnostics.
        expect(store.messages.getUninvokedLocalMessages(session.id)[0]?.content).toMatchObject({
            role: 'user',
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
    })

    it('delivers a duplicate-localId retry as queue even when the stored row retains steer', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-duplicate-pi',
            { path: '/tmp/delivery-mode-duplicate-pi', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, makePublisher() as any)

        await service.sendMessage(session.id, {
            text: 'original steer whose response is lost',
            localId: 'duplicate-steer',
            deliveryMode: 'steer'
        })
        await service.sendMessage(session.id, {
            text: 'retry requests queue',
            localId: 'duplicate-steer',
            deliveryMode: 'queue'
        })

        expect(cliEmitted).toHaveLength(2)
        expect(cliEmitted[0]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'steer' } } } }
        })
        expect(cliEmitted[1]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })
        const rows = store.messages.getUninvokedLocalMessages(session.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.content).toMatchObject({
            role: 'user',
            content: { text: 'original steer whose response is lost' },
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
    })

    it('downgrades a legacy persisted steer through the mature scheduled scan', () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-mature-pi',
            { path: '/tmp/delivery-mode-mature-pi', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, publisher as any)
        const scheduledAt = Date.now() - 1_000

        store.messages.addMessage(
            session.id,
            {
                role: 'user',
                content: { type: 'text', text: 'legacy scheduled steer' },
                meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
            },
            'mature-steer',
            scheduledAt
        )

        service.releaseMatureScheduledMessages(Date.now())

        expect(cliEmitted).toHaveLength(1)
        expect(cliEmitted[0]).toMatchObject({
            body: { message: { content: { meta: { deliveryMode: 'queue' } } } }
        })
        expect(store.messages.getUninvokedLocalMessages(session.id)[0]?.content).toMatchObject({
            role: 'user',
            meta: { sentFrom: 'webapp', deliveryMode: 'steer' }
        })
    })

    it('leaves non-user and already-queued content unchanged during CLI backfill', () => {
        const store = makeStore()
        const session = makeSession(store, 'delivery-mode-backfill-guards')
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)
        const agentContent = {
            role: 'agent',
            content: { type: 'text', text: 'agent event' },
            meta: { deliveryMode: 'steer', marker: 'keep-agent' }
        }
        const userWithoutMeta = {
            role: 'user',
            content: { type: 'text', text: 'legacy user' }
        }
        const queuedUser = {
            role: 'user',
            content: { type: 'text', text: 'already queued' },
            meta: { sentFrom: 'webapp', deliveryMode: 'queue', marker: 'keep-user' }
        }

        store.messages.addMessage(session.id, agentContent)
        store.messages.addMessage(session.id, userWithoutMeta, 'legacy-user')
        store.messages.addMessage(session.id, queuedUser, 'queued-user')

        const backfill = service.getDeliverableMessagesAfter(session.id, {
            afterSeq: 0,
            limit: 10,
            now: Date.now()
        })

        expect(backfill.map((message) => message.content)).toEqual([
            agentContent,
            userWithoutMeta,
            queuedUser
        ])
    })

    it('downgrades forged steer intent for non-Pi sessions and defaults omitted intent to queue', async () => {
        const store = makeStore()
        const session = makeSession(store, 'delivery-mode-non-pi')
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)

        await service.sendMessage(session.id, {
            text: 'forged steer',
            localId: 'non-pi-steer',
            deliveryMode: 'steer'
        })
        await service.sendMessage(session.id, {
            text: 'missing mode',
            localId: 'missing-mode'
        })

        const rows = store.messages.getUninvokedLocalMessages(session.id)
        expect(rows).toHaveLength(2)
        expect(rows.map((row) => {
            const content = row.content as { meta?: { deliveryMode?: unknown } }
            return content.meta?.deliveryMode
        })).toEqual(['queue', 'queue'])
    })

    it('normalizes direct scheduled steer requests to queue', async () => {
        const store = makeStore()
        const session = store.sessions.getOrCreateSession(
            'delivery-mode-pi-scheduled',
            { path: '/tmp/delivery-mode-pi-scheduled', host: 'localhost', flavor: 'pi' },
            null,
            'default'
        )
        const service = new MessageService(store, makeTrackingIo().io, makePublisher() as any)

        await service.sendMessage(session.id, {
            text: 'scheduled steer',
            localId: 'pi-scheduled-steer',
            scheduledAt: Date.now() + 60_000,
            deliveryMode: 'steer'
        })

        expect(store.messages.getUninvokedLocalMessages(session.id)[0]?.content).toMatchObject({
            meta: { deliveryMode: 'queue' }
        })
    })
})

// ---------------------------------------------------------------------------
// releaseMatureScheduledMessages
// ---------------------------------------------------------------------------

describe('MessageService.releaseMatureScheduledMessages', () => {
    function makeTrackingIo(): { io: Server; cliEmitted: unknown[] } {
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        return { io, cliEmitted }
    }

    it('emits mature messages to /cli', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-emit')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        // Insert mature scheduled message directly via store
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-r', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        expect(cliEmitted).toHaveLength(1)
    })

    it('emits scheduled-matured once per session for web session-list refresh', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-sse')
        const publisher = makePublisher()
        const { io } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'one' } }, 'local-a', past)
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'two' } }, 'local-b', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        const matured = publisher.events.filter((event) => event.type === 'scheduled-matured')
        expect(matured).toEqual([{ type: 'scheduled-matured', sessionId: session.id }])
    })

    it('does NOT re-emit scheduled-matured on later ticks while CLI ack is pending', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-sse-no-repeat')
        const publisher = makePublisher()
        const { io } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-repeat', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)
        service.releaseMatureScheduledMessages(now + 60_000)

        const matured = publisher.events.filter((event) => event.type === 'scheduled-matured')
        expect(matured).toHaveLength(1)
    })

    it('emits scheduled-matured when first scan is long after scheduled_at', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-sse-late-scan')
        const publisher = makePublisher()
        const { io } = makeTrackingIo()

        const now = Date.now()
        const past = now - 60_000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-late', past)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        const matured = publisher.events.filter((event) => event.type === 'scheduled-matured')
        expect(matured).toEqual([{ type: 'scheduled-matured', sessionId: session.id }])
    })

    it('does NOT call markMessagesInvoked (pitfall #2 guard): message is re-emitted on next tick', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-no-mark')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-nm', past)

        const service = new MessageService(store, io, publisher as any)

        // First tick
        service.releaseMatureScheduledMessages(now)
        expect(cliEmitted).toHaveLength(1)

        // Second tick (simulating hub restart without CLI ack): must re-emit
        service.releaseMatureScheduledMessages(now + 5_000)
        expect(cliEmitted).toHaveLength(2)

        // invoked_at must still be NULL (not marked)
        const msgs = store.messages.getMessages(session.id)
        const msg = msgs.find(m => m.localId === 'local-nm')!
        expect(msg.invokedAt).toBeNull()
    })

    it('does NOT emit future scheduled messages', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-future')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const future = now + 60_000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-f', future)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        expect(cliEmitted).toHaveLength(0)
    })

    it('does NOT emit already-invoked messages', async () => {
        const store = makeStore()
        const session = makeSession(store, 'release-invoked')
        const publisher = makePublisher()
        const { io, cliEmitted } = makeTrackingIo()

        const now = Date.now()
        const past = now - 1000
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, 'local-inv', past)
        store.messages.markMessagesInvoked(session.id, ['local-inv'], now - 500)

        const service = new MessageService(store, io, publisher as any)
        service.releaseMatureScheduledMessages(now)

        expect(cliEmitted).toHaveLength(0)
    })

    // #10: true cold-start restart simulation — new Store + new MessageService
    // share the same SQLite file, replicating what hub restart actually does.
    it('#10 hub cold-start restart: mature message is re-emitted by new Store+Service (true restart sim)', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-restart-test-'))
        const dbPath = join(dir, 'test.db')
        let store1: Store | undefined
        let store2: Store | undefined
        try {
            // First "run": write a mature scheduled message to disk
            store1 = new Store(dbPath)
            const session = store1.sessions.getOrCreateSession('restart-test', { path: '/tmp/restart' }, null, 'default')
            const sessionId = session.id
            const now = Date.now()
            const past = now - 2000
            store1.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: 'restart me' } }, 'local-restart', past)

            // Simulate hub shutdown before opening a fresh Store.
            store1.close()
            store1 = undefined

            // Second "run": fresh Store + fresh MessageService (cold start)
            store2 = new Store(dbPath)
            const cliEmitted: unknown[] = []
            const io2 = {
                of: (ns: string) => ({
                    to: (_room: string) => ({
                        emit: (_event: string, data: unknown) => {
                            if (ns === '/cli') cliEmitted.push(data)
                        },
                        timeout: (_ms: number) => ({ emit: () => {} })
                    }),
                    adapter: { rooms: { get: () => undefined } }
                })
            } as unknown as Server
            const publisher2 = { emit: () => {}, events: [] }

            const service2 = new MessageService(store2, io2, publisher2 as any)
            // After cold start, first tick should discover and emit the mature message
            service2.releaseMatureScheduledMessages(now + 5_000)

            expect(cliEmitted).toHaveLength(1)

            // invoked_at must still be null (CLI hasn't acked yet)
            const msgs = store2.messages.getMessages(sessionId)
            const msg = msgs.find(m => m.localId === 'local-restart')!
            expect(msg.invokedAt).toBeNull()
        } finally {
            store2?.close()
            store1?.close()
            rmSync(dir, { recursive: true, force: true })
        }
    })
})

// ---------------------------------------------------------------------------
// HAPI Bot R4: session-end sweep must not stamp mature scheduled rows
// ---------------------------------------------------------------------------

describe('MessageService.sweepImmediateQueuedOnSessionEnd — scheduled rows are preserved', () => {
    function makeNoopIo(): Server {
        return {
            of: (_ns: string) => ({
                to: (_room: string) => ({
                    emit: () => {},
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
    }

    function makeTrackingIo(): { io: Server; cliEmitted: unknown[] } {
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        return { io, cliEmitted }
    }

    it('mature scheduled row at session-end stays uninvoked and is emitted by the next mature scan', () => {
        // R4 race scenario A: CLI dies just after scheduled_at <= now but before
        // the next 5s mature-scan tick — the sweep must NOT touch the scheduled row.
        const store = makeStore()
        const session = makeSession(store, 'r4-mature-sweep')
        const publisher = makePublisher()
        const now = Date.now()
        const past = now - 1000

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'mature scheduled' } },
            'local-mature',
            past
        )

        const service = new MessageService(store, makeNoopIo(), publisher as any)

        const result = service.sweepImmediateQueuedOnSessionEnd(session.id, now)
        expect(result).toBeNull()
        // No SSE side effect when there is nothing to sweep.
        expect(publisher.events.filter(e => e.type === 'messages-consumed')).toHaveLength(0)

        // Row is still uninvoked and still mature — the next scan picks it up.
        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === 'local-mature')?.invokedAt).toBeNull()

        // Mature-scan tick after re-attach delivers the row.
        const { io, cliEmitted } = makeTrackingIo()
        const service2 = new MessageService(store, io, publisher as any)
        service2.releaseMatureScheduledMessages(now)
        expect(cliEmitted).toHaveLength(1)
    })

    it('mature scheduled row already emitted but not yet acked stays uninvoked across session-end and is re-emitted', () => {
        // R4 race scenario B: mature scan emits at T+0, CLI receives but dies
        // before sending messages-consumed.  Session-end fires while invoked_at
        // is still NULL.  The sweep must preserve the row (scheduled_at IS NOT
        // NULL filter) so the next mature-scan tick re-emits it — preserving the
        // documented "re-emit until ack" contract for scheduled rows.
        const store = makeStore()
        const session = makeSession(store, 'r4-emit-noack-sweep')
        const publisher = makePublisher()
        const now = Date.now()
        const past = now - 1000

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'emit-noack' } },
            'local-noack',
            past
        )

        // First mature-scan emit — does NOT write invoked_at (R3 contract).
        const { io: io1, cliEmitted: emitted1 } = makeTrackingIo()
        const service1 = new MessageService(store, io1, publisher as any)
        service1.releaseMatureScheduledMessages(now)
        expect(emitted1).toHaveLength(1)
        // Confirm invoked_at is still null (the runner crashed before acking).
        expect(
            store.messages.getUninvokedLocalMessages(session.id)
                .find(m => m.localId === 'local-noack')?.invokedAt
        ).toBeNull()

        // Session-end fires.  Sweep must leave the row alone.
        const sweepResult = service1.sweepImmediateQueuedOnSessionEnd(session.id, now)
        expect(sweepResult).toBeNull()
        expect(publisher.events.filter(e => e.type === 'messages-consumed')).toHaveLength(0)
        expect(
            store.messages.getUninvokedLocalMessages(session.id)
                .find(m => m.localId === 'local-noack')?.invokedAt
        ).toBeNull()

        // Re-attach: next mature-scan tick re-emits the same row.
        const { io: io2, cliEmitted: emitted2 } = makeTrackingIo()
        const service2 = new MessageService(store, io2, publisher as any)
        service2.releaseMatureScheduledMessages(now + 5000)
        expect(emitted2).toHaveLength(1)
    })

    it('immediate-queued (no scheduled_at) IS swept and stamped invoked at session-end', () => {
        // Confirms the sweep still does its primary job for true immediate rows.
        const store = makeStore()
        const session = makeSession(store, 'r4-immediate-sweep')
        const publisher = makePublisher()
        const now = Date.now()

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'immediate' } },
            'local-imm'
        )

        const service = new MessageService(store, makeNoopIo(), publisher as any)
        const result = service.sweepImmediateQueuedOnSessionEnd(session.id, now)
        expect(result).not.toBeNull()
        expect(result?.localIds).toEqual(['local-imm'])

        // SSE side effect carries the swept localIds for the floating bar.
        const consumed = publisher.events.find(e => e.type === 'messages-consumed') as
            | { type: 'messages-consumed'; sessionId: string; localIds: string[]; invokedAt: number }
            | undefined
        expect(consumed).toBeDefined()
        expect(consumed?.localIds).toEqual(['local-imm'])

        // Row is now stamped — bar can clear.
        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === 'local-imm')).toBeUndefined()
    })

    it('peer row (ping-peer- localId) is exempt: session-end cannot confirm an unconsumed peer message, replay preserves pending, real ACK confirms', () => {
        const store = makeStore()
        const session = makeSession(store, 'peer-sweep-exempt')
        const publisher = makePublisher()
        const now = Date.now()

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'peer nudge' } },
            'ping-peer-abc123'
        )
        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'ordinary' } },
            'local-ordinary'
        )

        const service = new MessageService(store, makeNoopIo(), publisher as any)
        const result = service.sweepImmediateQueuedOnSessionEnd(session.id, now)

        // Ordinary row swept; peer row untouched — no synthetic confirmation.
        expect(result?.localIds).toEqual(['local-ordinary'])
        const consumed = publisher.events.filter(e => e.type === 'messages-consumed')
        expect(consumed).toHaveLength(1)
        expect((consumed[0] as { localIds: string[] }).localIds).toEqual(['local-ordinary'])

        // Peer row stays pending (refresh/reconnect preserves it).
        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === 'ping-peer-abc123')?.invokedAt).toBeNull()

        // Re-attach replay still re-emits the unconsumed peer row.
        const { io, cliEmitted } = makeTrackingIo()
        const service2 = new MessageService(store, io, publisher as any)
        expect(service2.replayImmediateQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(1)

        // A real runtime ACK confirms the peer row.
        store.messages.markMessagesInvoked(session.id, ['ping-peer-abc123'], now + 1000)
        expect(
            store.messages.getUninvokedLocalMessages(session.id)
                .find((m) => m.localId === 'ping-peer-abc123')
        ).toBeUndefined()
    })

    it('job-wake row (hapi-job-wake: localId) is exempt: session-end cannot confirm an unconsumed wake, replay preserves pending (#1489)', () => {
        const store = makeStore()
        const session = makeSession(store, 'job-wake-sweep-exempt')
        const publisher = makePublisher()
        const now = Date.now()
        const wakeLocalId = 'hapi-job-wake:batch:claim-abc'

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: '[hapi job] Attached job reached completed' } },
            wakeLocalId
        )
        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'ordinary' } },
            'local-ordinary'
        )

        const service = new MessageService(store, makeNoopIo(), publisher as any)
        const result = service.sweepImmediateQueuedOnSessionEnd(session.id, now)

        expect(result?.localIds).toEqual(['local-ordinary'])
        const consumed = publisher.events.filter(e => e.type === 'messages-consumed')
        expect(consumed).toHaveLength(1)
        expect((consumed[0] as { localIds: string[] }).localIds).toEqual(['local-ordinary'])

        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === wakeLocalId)?.invokedAt).toBeNull()

        const { io, cliEmitted } = makeTrackingIo()
        const service2 = new MessageService(store, io, publisher as any)
        expect(service2.replayImmediateQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(1)

        store.messages.markMessagesInvoked(session.id, [wakeLocalId], now + 1000)
        expect(
            store.messages.getUninvokedLocalMessages(session.id)
                .find((m) => m.localId === wakeLocalId)
        ).toBeUndefined()
    })

    it('duplicate ACK on a peer row preserves the original consumption timestamp (first-write-wins)', () => {
        const store = makeStore()
        const session = makeSession(store, 'peer-dup-ack')
        const now = Date.now()

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'peer nudge' } },
            'ping-peer-dup1'
        )

        // Actual hub consumption: first ACK stamps invoked_at.
        store.messages.markMessagesInvoked(session.id, ['ping-peer-dup1'], now)
        const first = store.messages.getMessages(session.id)
            .find((m) => m.localId === 'ping-peer-dup1')?.invokedAt
        expect(first).toBe(now)

        // Duplicate/late ACK must not move the timestamp.
        store.messages.markMessagesInvoked(session.id, ['ping-peer-dup1'], now + 60_000)
        expect(
            store.messages.getMessages(session.id)
                .find((m) => m.localId === 'ping-peer-dup1')?.invokedAt
        ).toBe(now)
    })

    it('future scheduled (scheduled_at > now) is also preserved by the sweep', () => {
        const store = makeStore()
        const session = makeSession(store, 'r4-future-sweep')
        const publisher = makePublisher()
        const now = Date.now()
        const future = now + 60_000

        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'future' } },
            'local-future',
            future
        )

        const service = new MessageService(store, makeNoopIo(), publisher as any)
        const result = service.sweepImmediateQueuedOnSessionEnd(session.id, now)
        expect(result).toBeNull()
        expect(publisher.events.filter(e => e.type === 'messages-consumed')).toHaveLength(0)

        const stillQueued = store.messages.getUninvokedLocalMessages(session.id)
        expect(stillQueued.find((m) => m.localId === 'local-future')?.invokedAt).toBeNull()
    })

    it('agent session events with a localId keep invoked_at NULL and their position across the sweep', () => {
        // Session events (opencode compaction ":started") carry a stable localId but
        // have no ack path, so they used to match the sweep's "immediate queued"
        // selection and got force-invoked at every session end. That restamped their
        // position_at (COALESCE(invoked_at, created_at)) to the reopen time, which
        // resurfaced days-old events at the bottom of the thread as if new. The
        // sweep's contract is queued USER prompts; agent event rows must keep their
        // original invoked_at/position.
        const store = makeStore()
        const session = makeSession(store, 'r4-agent-event-sweep')
        const publisher = makePublisher()
        const now = Date.now()
        const oldCreated = now - 2 * 24 * 60 * 60 * 1000

        const localId = 'opencode:ses_x:compaction:msg_1b40439c:started'
        store.messages.addMessage(
            session.id,
            { role: 'agent', content: { id: 'e1', type: 'event', data: { type: 'message', message: '📦 Compaction started' } } },
            localId,
            undefined,
            oldCreated
        )

        const service = new MessageService(store, makeNoopIo(), publisher as any)
        const result = service.sweepImmediateQueuedOnSessionEnd(session.id, now)
        expect(result).toBeNull()
        expect(publisher.events.filter(e => e.type === 'messages-consumed')).toHaveLength(0)

        const row = store.messages.getMessages(session.id).find((m) => m.localId === localId)
        expect(row?.invokedAt).toBeNull()
        expect(row?.createdAt).toBe(oldCreated)
    })

    it('an enveloped user prompt with a lost ack is still swept and replayed', () => {
        // Role detection must match the sibling delivery logic: some rows carry the
        // role inside an envelope ({message: …}, {data:{message}}, {payload:{message}})
        // rather than at the top level, and unwrapRoleWrappedRecordEnvelope is the
        // one unwrapper both paths should agree on.
        const store = makeStore()
        const session = makeSession(store, 'r4-enveloped-sweep')
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, makePublisher() as any)

        const enveloped = { message: { role: 'user', content: { type: 'text', text: 'enveloped prompt' } } }
        store.messages.addMessage(session.id, enveloped, 'enveloped-lost-ack')

        // Replay delivers it to the CLI room like any queued prompt.
        expect(service.replayImmediateQueuedMessages(session.id)).toBe(1)
        expect(cliEmitted).toHaveLength(1)

        // The session-end sweep force-invokes it once the CLI is gone.
        const sweepAt = Date.now()
        const swept = service.sweepImmediateQueuedOnSessionEnd(session.id, sweepAt)
        expect(swept?.localIds).toEqual(['enveloped-lost-ack'])
        expect(store.messages.getLocalMessageStates(session.id, ['enveloped-lost-ack'])[0]?.invokedAt).toBe(sweepAt)
    })

    it('attach-time replay skips agent session-event rows instead of re-delivering them', () => {
        const store = makeStore()
        const session = makeSession(store, 'r4-enveloped-replay-excludes-events')
        const { io, cliEmitted } = makeTrackingIo()
        const service = new MessageService(store, io, makePublisher() as any)

        store.messages.addMessage(
            session.id,
            { role: 'agent', content: { id: 'e1', type: 'event', data: { type: 'message', message: '📦 Compaction started' } } },
            'opencode:ses_x:compaction:msg_1:started'
        )

        expect(service.replayImmediateQueuedMessages(session.id)).toBe(0)
        expect(cliEmitted).toHaveLength(0)
        // The event row itself is untouched — still stored, still uninvoked.
        const row = store.messages.getMessages(session.id).find((m) => m.localId === 'opencode:ses_x:compaction:msg_1:started')
        expect(row?.invokedAt).toBeNull()
    })
})

it('preserves live confirmation state when an idempotent send repeats the same durable input', async () => {
    const store = makeStore()
    const session = makeSession(store, 'duplicate-pending-input')
    const events: SyncEvent[] = []
    const service = new MessageService(store, {} as Server, { emit(event: SyncEvent) { events.push(event) } } as EventPublisher)
    const message = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'correction' } }, 'same-local')
    store.messages.setMessagesDeliveryState(session.id, ['same-local'], 'dispatching')
    try {
        await service.sendMessage(session.id, { text: 'correction', localId: 'same-local' })
        const event = events.find(item => item.type === 'message-received')
        if (!event || event.type !== 'message-received') throw new Error('missing message echo')
        expect(event.message).toMatchObject({ id: message.id, localId: 'same-local', invokedAt: null, deliveryState: 'indeterminate', deliveryPending: true })
        expect(store.messages.countMessages(session.id)).toBe(1)
        expect(store.messages.lookupQueuedMessage(session.id, message.id).status).toBe('dispatching')
    } finally { store.close() }
})

describe('observed read revision receipts', () => {
    it('latest and completed catch-up receipt cover only their observed head', () => {
        const store = makeStore()
        try {
            const { id } = makeSession(store, 'read-receipt')
            const reply = (text: string) => ({ role: 'agent', content: { type: 'codex', data: { type: 'message', message: text } } })
            store.messages.addMessage(id, reply('one'), 'one', null, 1)
            const service = new MessageService(store, makeIo(() => {}), makePublisher() as unknown as EventPublisher)
            const first = service.getMessagesPage(id, { limit: 1 })
            expect(first.page.readThroughRevision).toBe(1)
            const after = { at: first.page.snapshotHeadAt!, seq: first.page.snapshotHeadSeq! }
            store.messages.addMessage(id, reply('two'), 'two', null, 2)
            store.messages.addMessage(id, reply('three'), 'three', null, 3)
            const partial = service.getMessagesPage(id, { limit: 1, after })
            expect(partial.page.hasMore).toBe(true)
            expect(partial.page.readThroughRevision).toBeUndefined()
            const until = { at: partial.page.snapshotHeadAt!, seq: partial.page.snapshotHeadSeq! }
            store.messages.addMessage(id, reply('concurrent'), 'four', null, 4)
            const bounded = service.getMessagesPage(id, { limit: 20, after, until })
            expect(bounded.page.readThroughRevision).toBeUndefined()
            expect(service.getMessagesPage(id, { limit: 20, after }).page.readThroughRevision).toBe(4)
            expect(service.getMessagesPage(id, { limit: 20, before: until }).page.readThroughRevision).toBeUndefined()
            expect(first.page.readThroughRevision).toBe(1)
        } finally { store.close() }
    })
})

describe('tool-call upsert write skip', () => {
    function toolCallContent(callId: string, fields: { input?: unknown; status?: string } = {}): unknown {
        return {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'tool-call',
                    callId,
                    name: 'Bash',
                    ...(fields.input !== undefined ? { input: fields.input } : {}),
                    ...(fields.status !== undefined ? { status: fields.status } : {})
                }
            }
        }
    }

    it('does not rewrite the row when a re-emitted tick changes nothing', () => {
        const store = makeStore()
        const session = makeSession(store, 'toolcall-noop-tick')

        const first = store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { input: { command: 'ls' }, status: 'in_progress' }), 'call-1')
        const repeat = store.messages.upsertToolCallMessage(session.id, toolCallContent('call-1', { input: { command: 'ls' }, status: 'in_progress' }), 'call-1')

        expect(repeat.updated).toBe(true)
        expect(repeat.message.id).toBe(first.message.id)
        expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        store.close()
    })
})

describe('a cancel whose message is still on its way', () => {
    /**
     * A device cancels a send while a request of it is on the wire, and may be gone when the request lands
     * (the page was closed, reloaded, or put behind other apps).
     */
    function makeHarness() {
        const store = makeStore()
        const session = makeSession(store, 'cancel-on-the-wire')
        const publisher = makePublisher()
        const cliEmitted: unknown[] = []
        const io = {
            of: (ns: string) => ({
                to: (_room: string) => ({
                    emit: (_event: string, data: unknown) => {
                        if (ns === '/cli') cliEmitted.push(data)
                    },
                    timeout: (_ms: number) => ({ emit: () => {} })
                }),
                adapter: { rooms: { get: () => undefined } }
            })
        } as unknown as Server
        const service = new MessageService(store, io, publisher as any)
        return { store, session, publisher, cliEmitted, service }
    }

    it('is answered as cancelled, and the message is not taken in when its request lands afterwards', async () => {
        const { store, session, publisher, cliEmitted, service } = makeHarness()
        const cancelled = await service.cancelQueuedMessage(session.id, 'local-on-the-wire')
        expect(cancelled.status).toBe('cancelled')

        const taken = await service.sendMessage(session.id, { text: 'never mind', localId: 'local-on-the-wire' })
        expect(taken.cancelledBeforeArrival).toBe(true)
        // No row, nothing to the CLI, nothing to the web: it is a message the user cancelled.
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        expect(cliEmitted).toHaveLength(0)
        expect(publisher.events.filter(e => e.type === 'message-received')).toHaveLength(0)
        // And asked about it, the hub says what became of it, so a device that opens again can settle its cancel.
        const answer = service.getQueuedState(session.id, ['local-on-the-wire', 'local-never-seen'])
        expect(answer.cancelledBeforeArrivalLocalIds).toEqual(['local-on-the-wire'])
        expect(answer.queuedLocalIds).toEqual([])
        expect(answer.indeterminateLocalIds).toEqual([])
        expect(answer.invokedLocalMessages).toEqual([])
        store.close()
    })

    it('counts for that message only: others of the session are taken in as ever', async () => {
        const { store, session, publisher, cliEmitted, service } = makeHarness()
        await service.cancelQueuedMessage(session.id, 'local-on-the-wire')
        publisher.events.length = 0

        const taken = await service.sendMessage(session.id, { text: 'this one stands', localId: 'local-kept' })
        expect(taken.cancelledBeforeArrival).toBeUndefined()
        expect(store.messages.getUninvokedLocalMessages(session.id).map(message => message.localId)).toEqual(['local-kept'])
        expect(cliEmitted).toHaveLength(1)
        expect(publisher.events.filter(e => e.type === 'message-received')).toHaveLength(1)
        store.close()
    })

    it('is left by a cancel that finds its row too: a later attempt of that message is not taken in once the row is gone', async () => {
        // The first request reached the hub and its answer was lost; the device retried, and that
        // request is still on its way when the user cancels the message.
        const { store, session, cliEmitted, service } = makeHarness()
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'local-here')
        const cancelled = await service.cancelQueuedMessage(session.id, 'local-here')
        expect(cancelled.status).toBe('cancelled')
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)

        cliEmitted.length = 0
        const later = await service.sendMessage(session.id, { text: 'hello', localId: 'local-here' })
        expect(later.cancelledBeforeArrival).toBe(true)
        // Not stored as a new row: the message was cancelled, and stays so.
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        expect(cliEmitted).toHaveLength(0)
        // And asked about it, now that the row is gone, the hub says what became of it.
        expect(service.getQueuedState(session.id, ['local-here']).cancelledBeforeArrivalLocalIds).toEqual(['local-here'])
        store.close()
    })

    it('is not kept for a prompt the hub sends in its own name: a job\'s wake goes under the same id until the agent takes it', async () => {
        // A wake's local id names the job's run, so that one sent twice is deduped — and one whose
        // delivery is retried goes under it again. Kept as a cancel, the first would drop every retry.
        const { store, session, service } = makeHarness()
        const queued = `${JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX}build:run-1`
        const gone = `${JOB_WAKE_MESSAGE_LOCAL_ID_PREFIX}build:run-2`
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'the job is done' } }, queued)
        for (const wake of [queued, gone]) {
            const cancelled = await service.cancelQueuedMessage(session.id, wake)
            expect(cancelled.status).toBe('cancelled')
        }
        expect(service.wasCancelledBeforeArrival(session.id, queued)).toBe(false)
        expect(service.wasCancelledBeforeArrival(session.id, gone)).toBe(false)

        for (const wake of [queued, gone]) {
            const sent = await service.sendMessage(session.id, { text: 'the job is done', localId: wake, sentFrom: 'hapi-system' })
            expect(sent.cancelledBeforeArrival).toBeUndefined()
        }
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(2)
        store.close()
    })

    it('is not remembered, and the message is said taken, when a CLI socket says it removed the item and the agent takes it meanwhile', async () => {
        // A reconnect overlap: one socket answers that it removed the item, and the consumed report of
        // another reaches the hub first. The guarded delete leaves the row as taken.
        const store = makeStore()
        const session = makeSession(store, 'cancel-removed-but-taken')
        const message = store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'local-taken')
        const publisher = makePublisher()
        const io = makeIo((ack) => {
            store.messages.markMessagesInvoked(session.id, ['local-taken'], 2_000)
            ack(null, [{ removed: true }])
        })
        const service = new MessageService(store, io, publisher as any)
        const cancelled = await service.cancelQueuedMessage(session.id, message.id)
        // Said as what it is — the agent has it — and no cancel is broadcast over it.
        expect(cancelled.status).toBe('invoked')
        expect(publisher.events.some((event) => event.type === 'message-cancelled')).toBe(false)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-taken')).toBe(false)
        const later = await service.sendMessage(session.id, { text: 'hello', localId: 'local-taken' })
        expect(later.cancelledBeforeArrival).toBeUndefined()
        store.close()
    })

    it('recorded again at the limit, makes room for itself: no other cancel goes for it', async () => {
        // A row's removal records its cancel, and the caller records it once more; at the limit, that
        // second one would have made the oldest cancel of the session go.
        const { store, session, service } = makeHarness()
        for (let i = 0; i < 200; i++) await service.cancelQueuedMessage(session.id, `local-${String(i).padStart(3, '0')}`)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(true)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-100')).toBe(true)
        await service.cancelQueuedMessage(session.id, 'local-100')
        expect(service.wasCancelledBeforeArrival(session.id, 'local-100')).toBe(true)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(true)
        // A new one still makes room, as before.
        await service.cancelQueuedMessage(session.id, 'local-new')
        expect(service.wasCancelledBeforeArrival(session.id, 'local-new')).toBe(true)
        expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(false)
        store.close()
    })

    it('carried back from a replacement when its clear is aborted, outlasts an older cancel of the same message kept for the source', async () => {
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-back')
        await service.cancelQueuedMessage(session.id, 'local-both')
        try {
            // A minute later it is cancelled again, in the replacement, and the clear is aborted.
            setSystemTime(Date.now() + 60_000)
            await service.cancelQueuedMessage(replacement.id, 'local-both')
            await service.cancelQueuedMessage(replacement.id, 'local-there')
            service.carryCancelsBack(replacement.id, session.id)
            // Ten minutes and a half after the first: over on its own; not with the later one.
            setSystemTime(Date.now() + 9 * 60_000 + 30_000)
            expect(service.wasCancelledBeforeArrival(session.id, 'local-both')).toBe(true)
            // One cancelled only there is the source's now too, and stays the replacement's.
            expect(service.wasCancelledBeforeArrival(session.id, 'local-there')).toBe(true)
            expect(service.wasCancelledBeforeArrival(replacement.id, 'local-there')).toBe(true)
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('and one it extends takes its new place in line, so that it is not let go before its time', async () => {
        // The session is at its limit, and the oldest entry it keeps is one that the carry extends: were it
        // to keep its place in line, the next cancel would evict it while it had longer to run than the rest.
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-order')
        for (let at = 0; at < 200; at++) await service.cancelQueuedMessage(session.id, `local-${String(at).padStart(3, '0')}`)
        try {
            setSystemTime(Date.now() + 60_000)
            await service.cancelQueuedMessage(replacement.id, 'local-000')
            service.carryCancelsBack(replacement.id, session.id)
            // One more makes room: the one that runs out first goes.
            await service.cancelQueuedMessage(session.id, 'local-new')
            expect(service.wasCancelledBeforeArrival(session.id, 'local-000')).toBe(true)
            expect(service.wasCancelledBeforeArrival(session.id, 'local-001')).toBe(false)
            expect(service.wasCancelledBeforeArrival(session.id, 'local-new')).toBe(true)
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('and two full sets merged keep the limit: the two hundred that run out last stay', async () => {
        // A clear aborted after each side had cancelled two hundred messages. Left as they came, the
        // session would keep four hundred — twice what a cancel may count on.
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-merged')
        for (let at = 0; at < 200; at++) await service.cancelQueuedMessage(session.id, `here-${String(at).padStart(3, '0')}`)
        try {
            // A minute later, as many again in the replacement, so that each of those runs out later.
            setSystemTime(Date.now() + 60_000)
            for (let at = 0; at < 200; at++) await service.cancelQueuedMessage(replacement.id, `there-${String(at).padStart(3, '0')}`)
            service.carryCancelsBack(replacement.id, session.id)
            for (let at = 0; at < 200; at++) {
                expect(service.wasCancelledBeforeArrival(session.id, `there-${String(at).padStart(3, '0')}`)).toBe(true)
            }
            // The limit still holds, and the older ones went for them.
            for (let at = 0; at < 200; at++) {
                expect(service.wasCancelledBeforeArrival(session.id, `here-${String(at).padStart(3, '0')}`)).toBe(false)
            }
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('and merged, they stand in the order they run out: the next cancel lets go of the one that runs out first', async () => {
        // The replacement's were recorded first and run out first. Appended behind the source's, as they
        // came, the next cancel would have let go of a newer one before them.
        const { store, session, service } = makeHarness()
        const replacement = makeSession(store, 'cancel-carried-order-merged')
        for (let at = 0; at < 100; at++) await service.cancelQueuedMessage(replacement.id, `there-${String(at).padStart(3, '0')}`)
        try {
            setSystemTime(Date.now() + 5 * 60_000)
            for (let at = 0; at < 150; at++) await service.cancelQueuedMessage(session.id, `here-${String(at).padStart(3, '0')}`)
            service.carryCancelsBack(replacement.id, session.id)
            const remembered = (prefix: string, count: number) => Array.from({ length: count }, (_, at) => `${prefix}-${String(at).padStart(3, '0')}`)
                .filter((localId) => service.wasCancelledBeforeArrival(session.id, localId)).length
            // Of the two hundred and fifty, the fifty that ran out first went with the merge.
            expect(remembered('there', 100)).toBe(50)
            expect(remembered('here', 150)).toBe(150)
            // One more makes room: one of those carried back, which run out first, goes for it…
            await service.cancelQueuedMessage(session.id, 'one-more')
            expect(remembered('there', 100)).toBe(49)
            // …and none of the source's own, which have longer to run.
            expect(remembered('here', 150)).toBe(150)
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('lets go, now and then, of the ones past their span in sessions that cancel no more', async () => {
        const { store, session, service } = makeHarness()
        const elsewhere = makeSession(store, 'cancel-on-the-wire-elsewhere')
        await service.cancelQueuedMessage(session.id, 'local-one')
        await service.cancelQueuedMessage(elsewhere.id, 'local-two')
        const remembered = () => (service as unknown as { cancelledBeforeArrival: Map<string, Map<string, number>> }).cancelledBeforeArrival
        expect([...remembered().keys()]).toEqual([session.id, elsewhere.id])
        // Past their span, a cancel in one of the two sessions is the next to be recorded.
        setSystemTime(Date.now() + CANCELLED_BEFORE_ARRIVAL_TTL_MS + 1)
        try {
            await service.cancelQueuedMessage(elsewhere.id, 'local-three')
            // The other session's is swept out with its map; this session keeps only the new one.
            expect([...remembered().keys()]).toEqual([elsewhere.id])
            expect([...remembered().get(elsewhere.id)!.keys()]).toEqual(['local-three'])
        } finally {
            setSystemTime()
            store.close()
        }
    })

    it('is remembered in the same step in which its row goes: a request landing right behind the cancel is not taken in', async () => {
        // The first request reached the hub, and the device retried; the retry is waiting for its turn to be
        // translated. At the very moment the CLI's confirmation removes the first row, that turn comes: the
        // retry is stored in the next step of the event loop, before the cancel's own caller resumes.
        const store = makeStore()
        const session = makeSession(store, 'cancel-on-the-wire')
        let release!: () => void
        const translating = new Promise<void>((resolve) => { release = resolve })
        let translations = 0
        const service = new MessageService(store, makeIo((ack) => ack(null, [{ removed: true }])), makePublisher() as any, undefined, {
            available: true,
            // The retry's translation is the promise the send waits on, with no step in between.
            translate: () => (++translations === 1 ? Promise.resolve('Hello') : translating),
        } as any, async () => true)
        await service.sendMessage(session.id, { text: '你好', localId: 'local-here' })
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)

        const retry = service.sendMessage(session.id, { text: '你好', localId: 'local-here' })
        // …and it has reached its translation and is waiting there.
        for (let i = 0; i < 20; i++) await Promise.resolve()
        const deleteRow = store.messages.deleteQueuedMessageById.bind(store.messages)
        ;(store.messages as unknown as { deleteQueuedMessageById: unknown }).deleteQueuedMessageById = (sessionId: string, id: string) => {
            const removed = deleteRow(sessionId, id)
            release()
            return removed
        }
        const cancelled = await service.cancelQueuedMessage(session.id, 'local-here')
        expect(cancelled.status).toBe('cancelled')
        // The retry lands right behind the cancel: not taken in.
        expect((await retry).cancelledBeforeArrival).toBe(true)
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        store.close()
    })

    it('is not kept for a session task\'s prompt: a task resumed after a pause sends that same prompt again', async () => {
        // Pausing a task whose prompt is waiting takes the prompt back, and that cancels its row here.
        // Resuming the task sends that same prompt again, under the same id: kept as a cancel, the
        // second send would be dropped, and the task would count the run as sent.
        const { store, session, service } = makeHarness()
        const prompt = `${SESSION_TASK_MESSAGE_LOCAL_ID_PREFIX}task-1:1`
        await service.sendMessage(session.id, { text: 'a', localId: prompt, sentFrom: 'webapp' })
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)
        expect(await service.cancelQueuedMessage(session.id, prompt)).toMatchObject({ status: 'cancelled' })

        const again = await service.sendMessage(session.id, { text: 'a', localId: prompt, sentFrom: 'webapp' })
        expect(again.cancelledBeforeArrival).toBeUndefined()
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)
        expect(service.wasCancelledBeforeArrival(session.id, prompt)).toBe(false)
        store.close()
    })

    it('does not outstay its span', async () => {
        const { store, session, service } = makeHarness()
        await service.cancelQueuedMessage(session.id, 'local-on-the-wire')
        expect(service.wasCancelledBeforeArrival(session.id, 'local-on-the-wire')).toBe(true)
        setSystemTime(Date.now() + CANCELLED_BEFORE_ARRIVAL_TTL_MS + 1)
        try {
            expect(service.wasCancelledBeforeArrival(session.id, 'local-on-the-wire')).toBe(false)
            const taken = await service.sendMessage(session.id, { text: 'late after all', localId: 'local-on-the-wire' })
            expect(taken.cancelledBeforeArrival).toBeUndefined()
            expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(1)
        } finally {
            setSystemTime()
            store.close()
        }
    })
})
