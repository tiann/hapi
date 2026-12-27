import { MessageService } from '../../../sync/messageService'
import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import { Store, type StoredSession } from '../../../store'
import type { SyncEvent } from '../../../sync/syncEngine'
import type { CliSocketWithData } from '../../socketTypes'
import { registerSessionHandlers } from './sessionHandlers'

class FakeSocket {
    readonly roomEvents: Array<{ room: string; event: string; data: unknown }> = []
    private readonly handlers = new Map<string, (data: unknown, ack?: (response: unknown) => void) => void>()

    on(event: string, handler: (data: unknown, ack?: (response: unknown) => void) => void): this {
        this.handlers.set(event, handler)
        return this
    }

    to(room: string): { emit: (event: string, data: unknown) => void } {
        return {
            emit: (event: string, data: unknown) => {
                this.roomEvents.push({ room, event, data })
            }
        }
    }

    trigger(event: string, data: unknown, ack?: (response: unknown) => void): void {
        this.handlers.get(event)?.(data, ack)
    }
}

it('does not rebroadcast stored messages and retains repeated consumption acknowledgements', () => {
    const store = new Store(':memory:')
    const session = store.sessions.getOrCreateSession('dedupe-replay', {}, null, 'default')
    const socket = new FakeSocket()
    const events: SyncEvent[] = []
    const progress = mock(() => {})
    registerSessionHandlers(socket as unknown as CliSocketWithData, {
        store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
        onWebappEvent: event => events.push(event), onAgentProgress: progress
    })
    const message = { sid: session.id, localId: 'stable-1', message: { role: 'user', content: { type: 'text', text: 'hello' } } }
    socket.trigger('message', message)
    socket.trigger('messages-consumed', { sid: session.id, localIds: ['stable-1'] })
    socket.trigger('message', message)
    socket.trigger('messages-consumed', { sid: session.id, localIds: ['stable-1'] })
    expect(events.filter(event => event.type === 'message-received')).toHaveLength(1)
    expect(events.filter(event => event.type === 'messages-consumed')).toHaveLength(2)
    expect(progress).toHaveBeenCalledTimes(1)
    expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
    store.close()
})

describe('a locally handled command does not answer the agent (#1717)', () => {
    function harness() {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('local-command', {}, null, 'default')
        const socket = new FakeSocket()
        const delivered = mock((_sid: string, _at: number) => {})
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent() {}, onPromptDelivered: delivered
        })
        return { store, session, socket, delivered }
    }

    function sendPrompt(socket: FakeSocket, sid: string, localId: string): void {
        socket.trigger('message', {
            sid, localId, message: { role: 'user', content: { type: 'text', text: '/status' } }
        })
    }

    it('clears the blocker when the prompt actually reaches the agent', () => {
        // Positive control: the same shape WITHOUT the local-handler flag must
        // still clear, or the assertion below would pass on a handler that
        // never fires at all.
        const { socket, session, delivered, store } = harness()
        sendPrompt(socket, session.id, 'answer-1')
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['answer-1'] })

        expect(delivered).toHaveBeenCalledTimes(1)
        store.close()
    })

    it('reports the maintenance turn UP to the hub, not just hub-side', () => {
        // My previous test for this called `markMaintenanceTurn` on the cache
        // directly, so it could not see that the callback was declared in both
        // option types and supplied by `startHub` but never forwarded to this
        // handler — the fix was dead on arrival in production. Asserting the
        // callback actually fires is what pins the wiring.
        const { socket, session, store } = harness()
        const maintenance: string[] = []
        const socket2 = new FakeSocket()
        registerSessionHandlers(socket2 as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session }),
            emitAccessError() {},
            onWebappEvent() {},
            onMaintenanceTurn: (sid) => { maintenance.push(sid) }
        })
        socket2.trigger('message', {
            sid: session.id,
            localId: 'compact-wire',
            message: { role: 'user', content: { type: 'text', text: '/compact' } }
        })
        socket2.trigger('messages-consumed', {
            sid: session.id, localIds: ['compact-wire'], maintenance: true
        })

        expect(maintenance).toEqual([session.id])
        void socket
        store.close()
    })

    it('leaves the blocker alone for a maintenance command, which keeps its grace', () => {
        // OpenCode acknowledges /compact when it DEQUEUES the command, before
        // compaction starts, and that consumed a command rather than
        // delivering a prompt. It cannot reuse `clearQueuedThinkingGrace`,
        // because /compact must KEEP that grace for the prompts queued behind
        // it — so without a separate flag the hub cleared an unanswered
        // blocker, and a cancellation during setup consumed no rows, leaving
        // the blocker gone for good.
        const { socket, session, delivered, store } = harness()
        sendPrompt(socket, session.id, 'compact-1')
        socket.trigger('messages-consumed', {
            sid: session.id, localIds: ['compact-1'], maintenance: true
        })

        expect(delivered).not.toHaveBeenCalled()
        store.close()
    })

    it('leaves the blocker alone for a command the CLI handled itself', () => {
        // Copilot `/model`, Pi `/stats`, a rejected or aborted message, a
        // failed steer: the CLI consumes the row and returns without ever
        // prompting the agent. The operator typed something, so the row is
        // genuinely consumed — but the question the agent asked is still
        // unanswered, and clearing here dropped it out of the Blocked section
        // with nobody having answered it.
        const { socket, session, delivered, store } = harness()
        sendPrompt(socket, session.id, 'slash-1')
        socket.trigger('messages-consumed', {
            sid: session.id, localIds: ['slash-1'], clearQueuedThinkingGrace: true
        })

        expect(delivered).not.toHaveBeenCalled()
        store.close()
    })
})

describe('hub arrival survives the socket hop into ingestion (#1717)', () => {
    function footerText(status: string): string {
        return `Prose.\n\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
            version: 1, status, summary: `s-${status}`
        })}`
    }

    it('carries receivedAt on the emitted event, so ingestion does not fall back to the runner clock', () => {
        // The handler builds the event by hand, and dropping `receivedAt` there
        // silently defeated the whole boundary: ingestion fell back to
        // `createdAt`, which is the agent runner's clock. A slow-clock runner's
        // genuine blocked footer then looked older than the hub's delivery
        // stamp and was rejected — the session never appeared in Blocked.
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('arrival-hop', {}, null, 'default')
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event)
        })

        // Runner clock an hour behind the hub.
        const runnerStamp = Date.now() - 3_600_000
        socket.trigger('message', {
            sid: session.id,
            message: {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText('blocked') }] } }
                }
            },
            createdAt: runnerStamp
        })

        const received = events.find(event => event.type === 'message-received') as
            { message: { createdAt: number; receivedAt?: number | null } } | undefined
        expect(received).toBeTruthy()
        expect(received!.message.createdAt).toBe(runnerStamp)
        // The arrival is the hub's own, not the runner's — that is the whole
        // point, so assert they actually differ.
        expect(received!.message.receivedAt).toBeGreaterThan(runnerStamp)
        store.close()
    })
})

describe('blocked chrome through the real socket-to-ingestion path (#1717)', () => {
    // stop() before close: SyncEngine's 5s inactivity tick otherwise outlives
    // the store and throws "Cannot use a closed database" between tests (#2970).
    const live: Array<{ engine: { stop(): void }; store: Store }> = []
    afterEach(() => {
        for (const { engine, store } of live.splice(0)) {
            engine.stop()
            store.close()
        }
    })

    function footerText(status: string): string {
        return `Prose.\n\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
            version: 1, status, summary: `s-${status}`
        })}`
    }

    async function wire(tag: string) {
        const { SyncEngine } = await import('../../../sync/syncEngine')
        const { RpcRegistry } = await import('../../rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        live.push({ engine, store })
        const session = engine.getOrCreateSession(tag, { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const stored = store.sessions.getSessionByNamespace(session.id, 'default')!
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: stored }),
            emitAccessError() {},
            onWebappEvent: (event) => engine.handleRealtimeEvent(event as SyncEvent),
            onSessionAlive: (payload) => engine.handleSessionAlive(payload),
            onPromptDelivered: (sid, at, steered) => engine.handlePromptDelivered(sid, at, steered)
        })
        return { store, engine, session, socket }
    }

    function sendFooter(socket: FakeSocket, sid: string, status: string, createdAt: number): void {
        socket.trigger('message', {
            sid,
            message: {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText(status) }] } }
                }
            },
            createdAt
        })
    }

    function deliverPrompt(socket: FakeSocket, sid: string, localId: string): void {
        socket.trigger('message', {
            sid, localId, message: { role: 'user', content: { type: 'text', text: 'carry on' } }
        })
        socket.trigger('messages-consumed', { sid, localIds: [localId] })
    }

    it('shows a slow-clock runner blocked after the prompt that provoked it', async () => {
        // The runner is an hour behind, so its footer's author time predates
        // the hub's delivery stamp for the prompt that caused it. Only the
        // footer's hub ARRIVAL can tell the truth here, and it has to survive
        // the socket hop to be available at all.
        const { engine, session, socket } = await wire('socket-slow-clock')
        deliverPrompt(socket, session.id, 'prompt-1')

        sendFooter(socket, session.id, 'blocked', Date.now() - 3_600_000)

        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('does not readmit a delayed footer from the turn the prompt answered', async () => {
        // The other direction, and the reason arrival alone is not enough: this
        // footer was authored BEFORE the reply but reaches the hub after it, so
        // its arrival is genuinely later. The author time of the footer the
        // delivery superseded is what rejects it.
        const { engine, session, socket } = await wire('socket-delayed-sibling')
        const runnerNow = Date.now()

        sendFooter(socket, session.id, 'blocked', runnerNow - 10_000)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')

        deliverPrompt(socket, session.id, 'prompt-1')
        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()

        // Late output from that same, already-answered turn.
        sendFooter(socket, session.id, 'blocked', runnerNow - 20_000)

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('starts the turn of a prompt that waited out the previous turn when it is delivered', async () => {
        const { store, engine, session, socket } = await wire('socket-waiting-prompt')
        const alive = (thinking: boolean) => socket.trigger('session-alive', { sid: session.id, time: Date.now(), thinking })
        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'later' } },
            'scheduled-1',
            Date.now() - 1_000
        )

        alive(true)
        expect(engine.getSession(session.id)?.activeTurnStartedAt).toBeNull()
        alive(false)
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['scheduled-1'] })
        alive(true)

        const delivered = store.messages.getMessages(session.id).find((message) => message.localId === 'scheduled-1')
        expect(delivered?.invokedAt).toBeNumber()
        expect(engine.getSession(session.id)?.activeTurnStartedAt).toBe(delivered!.invokedAt)

        // The next turn has no prompt of its own, so it must not reuse this one.
        alive(false)
        alive(true)
        expect(engine.getSession(session.id)?.activeTurnStartedAt).toBeNull()
    })

    it('starts the turn when the agent confirms its prompt after it began thinking, but not for a steer', async () => {
        const { engine, session, socket } = await wire('socket-late-confirmation')
        const consume = (localId: string, steered: boolean) => {
            socket.trigger('message', {
                sid: session.id, localId, message: { role: 'user', content: { type: 'text', text: 'hi' } }
            })
            socket.trigger('messages-consumed', { sid: session.id, localIds: [localId], steered })
        }
        socket.trigger('session-alive', { sid: session.id, time: Date.now(), thinking: true })

        consume('steer-1', true)
        expect(engine.getSession(session.id)?.activeTurnStartedAt).toBeNull()

        consume('prompt-1', false)
        expect(engine.getSession(session.id)?.activeTurnStartedAt).toBeNumber()
    })

    it('stores whether a consumed prompt joined the running turn', async () => {
        const { store, session, socket } = await wire('socket-joined-turn')
        for (const [localId, steered] of [['steer-1', true], ['prompt-1', undefined]] as const) {
            store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hi' } }, localId)
            socket.trigger('messages-consumed', { sid: session.id, localIds: [localId], ...(steered ? { steered } : {}) })
        }
        expect(store.messages.getMessages(session.id).map((row) => [row.localId, row.joinedTurn])).toEqual([['steer-1', 1], ['prompt-1', 0]])
    })

    it('stores that a Codex steer the hub had no row for joined the running turn', async () => {
        const { store, session, socket } = await wire('socket-native-steer')
        // What the CLI sends for an async answer (pinned in the CLI's apiSession.test.ts): the first acknowledgement finds no row.
        const consumed = { sid: session.id, localIds: ['answer'], steered: true }
        socket.trigger('messages-consumed', consumed)
        socket.trigger('message', { sid: session.id, localId: 'answer', message: { role: 'user', content: { type: 'text', text: 'Web' } } })
        socket.trigger('messages-consumed', consumed)
        expect(store.messages.getMessages(session.id).map((row) => [row.localId, row.joinedTurn])).toEqual([['answer', 1]])
    })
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

function reasoningContent(streamId: string, text: string, live: boolean): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: { type: 'reasoning', message: text, id: streamId, ...(live ? { live: true } : {}) }
        }
    }
}

function reasoningTextOf(message: { content: unknown }): string {
    return (message.content as { content: { data: { message: string } } }).content.data.message
}

type ToolCallFields = {
    input?: unknown
    status?: string
    nativeTitle?: string
}

function toolCallContent(callId: string, fields: ToolCallFields = {}): unknown {
    return {
        role: 'agent',
        content: {
            type: AGENT_MESSAGE_PAYLOAD_TYPE,
            data: {
                type: 'tool-call',
                callId,
                name: 'Read',
                ...(fields.input !== undefined ? { input: fields.input } : {}),
                ...(fields.status !== undefined ? { status: fields.status } : {}),
                ...(fields.nativeTitle !== undefined ? { nativeTitle: fields.nativeTitle } : {})
            }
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

describe('cli session handlers', () => {
    it('advances the agent-progress clock when a tool-call tick merges into its row', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('merge-progress', {}, null, 'default')
        const socket = new FakeSocket()
        const progressTimes: number[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onAgentProgress: (sid, at) => progressTimes.push(at)
        })
        const now = Date.now()
        // Two ticks of one live call, two minutes apart per the CLI's own
        // transcript timestamps. The merged row keeps its first snapshot's
        // createdAt for stable ordering — but each tick must still advance
        // the keepalive-idle clock, or an ACP call with thinking=false and no
        // background task can be marked idle despite fresh updates.
        socket.trigger('message', {
            sid: session.id,
            message: toolCallContent('call-1', { status: 'running' }),
            createdAt: now - 120_000
        })
        expect(progressTimes).toHaveLength(1)
        socket.trigger('message', {
            sid: session.id,
            message: toolCallContent('call-1', { status: 'running', input: { file: 'b' } }),
            createdAt: now - 60_000
        })
        expect(progressTimes).toHaveLength(2)
        expect(progressTimes[1]!).toBeGreaterThan(progressTimes[0]!)
        expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        store.close()
    })
    it.each(['error', 'terminated'] as const)('holds queued, preparing, clear-held and late rows on recovery end (%s)', reason => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('recover', { flavor: 'opencode' }, null, 'default')
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        const service = new MessageService(store, {} as never, { emit: (e: SyncEvent) => events.push(e) } as never)
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onSweepImmediateQueued: (...args) => service.sweepImmediateQueuedOnSessionEnd(...args)
        })
        const add = (id: string, at?: number) => store.messages.addMessage(session.id,
            { role: 'user', content: { type: 'text', text: id } }, id, at)
        add('written')
        store.messages.markMessagesInvoked(session.id, ['written'], 123)
        add('scheduled', Date.now() + 60000)
        const ids = ['queued', '/clear', 'held', 'preparing', 'during-cleanup']
        ids.forEach(id => add(id))
        add('matured', Date.now() - 1000)
        socket.trigger('messages-indeterminate', { sid: session.id, localIds: ['matured', 'queued'] })
        expect(store.messages.lookupQueuedMessage(session.id, 'matured').status).toBe('queued')
        expect(store.messages.lookupQueuedMessage(session.id, 'queued').status).toBe('indeterminate')
        socket.trigger('session-end', { sid: session.id, time: Date.now(), reason, holdUndelivered: true })
        const rows = store.messages.getAllMessages(session.id)
        expect(rows.filter(r => r.invokedAt === null && r.deliveryState === 'indeterminate').map(r => r.localId)).toEqual(ids)
        expect(rows.find(r => r.localId === 'written')?.invokedAt).toBe(123)
        expect(events).toEqual([{ type: 'messages-indeterminate', sessionId: session.id, localIds: ids.slice(1) }])
        store.close()
    })

    it.each([undefined, 'terminated', 'error'] as const)('preserves shared Codex pending input on execution exit (%s)', reason => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('shared-end', { flavor: 'codex', capabilities: { concurrentClients: true } }, null, 'default')
        store.messages.addMessage(session.id, { text: 'pending' }, 'pending')
        const socket = new FakeSocket(); const sweep = mock(); const end = mock()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onSweepImmediateQueued: sweep, onSessionEnd: end
        })
        socket.trigger('session-end', { sid: session.id, time: Date.now(), reason })
        expect(sweep).not.toHaveBeenCalled(); expect(end).toHaveBeenCalledTimes(1)
        expect(store.messages.getAllMessages(session.id)[0]).toMatchObject({ localId: 'pending', invokedAt: null })
        store.close()
    })
    it('mirrors native queued edits/removal without overwriting or deleting a consumed row', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('shared-queue', { capabilities: { concurrentClients: true } }, null, 'default')
        const socket = new FakeSocket(); const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {}, onWebappEvent: event => events.push(event)
        })
        const sync = (localId: string, text: string | null) => socket.trigger('native-queue-message', { sid: session.id, localId, text })
        sync('queued', 'one'); sync('queued', 'edited')
        expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        expect(store.messages.getAllMessages(session.id)[0]).toMatchObject({ invokedAt: null, content: {
            content: { text: 'edited' }, meta: { sentFrom: 'cli', isNativeQueuedMessage: true }
        } })
        sync('queued', null); expect(events.at(-1)).toMatchObject({ type: 'message-cancelled', localId: 'queued' })
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'original', attachments: [{ name: 'image.png' }] }, meta: { sentFrom: 'web' } }, 'attachment')
        sync('attachment', 'edited')
        expect(store.messages.getAllMessages(session.id)[0]).toMatchObject({ content: { content: { attachments: [{ name: 'image.png' }], text: 'edited' }, meta: { sentFrom: 'web' } } })
        sync('attachment', null)
        sync('consumed', 'executed'); store.messages.markMessagesInvoked(session.id, ['consumed'], Date.now())
        sync('consumed', 'stale'); sync('consumed', null)
        expect(store.messages.getAllMessages(session.id)[0]).toMatchObject({ content: { content: { text: 'executed' } } })
    })
    it('preserves immediate queued rows for cleared handoff transfer', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('clear-end', {}, null, 'default')
        store.messages.addMessage(session.id, { text: 'held' }, 'held-local')
        const socket = new FakeSocket()
        let swept = false
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {},
            onSweepImmediateQueued: () => { swept = true }
        })
        socket.trigger('session-end', { sid: session.id, time: Date.now(), reason: 'cleared' })
        expect(swept).toBe(false)
        expect(store.messages.getAllMessages(session.id)).toEqual([
            expect.objectContaining({ localId: 'held-local', invokedAt: null })
        ])
    })

    it('collapses a live reasoning stream into its settled message', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('reasoning-stream-session', {}, null, 'default')
        const socket = new FakeSocket()

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })

        for (const text of ['th', 'thin', 'think']) {
            socket.trigger('message', { sid: session.id, message: reasoningContent('stream-1', text, true) })
        }
        socket.trigger('message', { sid: session.id, message: reasoningContent('stream-1', 'thinking', false) })
        // A second stream in the same turn must survive the first one's cleanup.
        socket.trigger('message', { sid: session.id, message: reasoningContent('stream-2', 'more', true) })

        expect(store.messages.getAllMessages(session.id).map(reasoningTextOf)).toEqual(['thinking', 'more'])
    })

    it('collapses a live text stream into its settled boundary message', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('text-stream-session', {}, null, 'default')
        const socket = new FakeSocket()

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })

        // Idle flushes: the CLI re-sends the growing buffer under one id,
        // marked live; the boundary flush re-sends the full text with only
        // the snapshot marker. Only the settled row may survive.
        const textContent = (streamId: string, text: string, live: boolean) => ({
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: {
                    type: 'message',
                    message: text,
                    id: streamId,
                    streamSnapshot: true,
                    ...(live ? { live: true } : {})
                }
            }
        })
        for (const text of ['He', 'Hello', 'Hello wor', 'Hello world, the ans']) {
            socket.trigger('message', { sid: session.id, message: textContent('text-1', text, true) })
        }
        socket.trigger('message', { sid: session.id, message: textContent('text-1', 'Hello world, the answer.', false) })

        const bodies = store.messages.getAllMessages(session.id)
            .map((message) => (message.content as { content: { data: { message: string } } }).content.data.message)
        expect(bodies).toEqual(['Hello world, the answer.'])
    })

    it('keeps plain text messages without a stream id untouched', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('plain-text-session', {}, null, 'default')
        const socket = new FakeSocket()

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })

        for (const text of ['one', 'two']) {
            socket.trigger('message', {
                sid: session.id,
                message: { role: 'agent', content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'message', message: text } } }
            })
        }

        expect(store.messages.getAllMessages(session.id)).toHaveLength(2)
    })

    it('keeps every reasoning snapshot that carries no stream id', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('reasoning-idless-session', {}, null, 'default')
        const socket = new FakeSocket()

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })

        for (const text of ['one', 'two']) {
            socket.trigger('message', {
                sid: session.id,
                message: { role: 'agent', content: { type: AGENT_MESSAGE_PAYLOAD_TYPE, data: { type: 'reasoning', message: text } } }
            })
        }

        expect(store.messages.getAllMessages(session.id)).toHaveLength(2)
    })

    it('drops redundant goal status events before persistence and broadcast', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('goal-status-session', {}, null, 'default')
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        for (const message of [
            'Goal active · 8016 tokens',
            'Goal blocked',
            'Goal limited by usage · 8016 tokens'
        ]) {
            socket.trigger('message', {
                sid: session.id,
                message: redundantGoalStatusContent(message)
            })
        }

        expect(store.messages.getMessages(session.id)).toHaveLength(0)
        expect(socket.roomEvents).toHaveLength(0)
        expect(webEvents).toHaveLength(0)
    })

    it('emits a structured todos patch when a TodoWrite message lands (closes second half of #884)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('todos-session', { path: '/tmp', host: 'h' }, null, 'default')
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger('message', {
            sid: session.id,
            message: {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [
                                {
                                    type: 'tool_use',
                                    name: 'TodoWrite',
                                    input: {
                                        todos: [
                                            { content: 'pending thing', status: 'pending' },
                                            { content: 'done thing', status: 'completed' }
                                        ]
                                    }
                                }
                            ]
                        }
                    }
                }
            }
        })

        const sessionUpdated = webEvents.find((e) => e.type === 'session-updated')
        expect(sessionUpdated).toBeDefined()
        if (!sessionUpdated || sessionUpdated.type !== 'session-updated') return
        expect(sessionUpdated.data).toMatchObject({
            todos: {
                version: expect.any(Number),
                value: [
                    { content: 'pending thing', status: 'pending' },
                    { content: 'done thing', status: 'completed' }
                ]
            }
        })
        expect(typeof (sessionUpdated.data as { updatedAt?: number }).updatedAt).toBe('number')
        expect((sessionUpdated.data as { updatedAt?: number }).updatedAt).toBeGreaterThan(0)
    })

    it('emits a structured metadata patch on update-metadata RPC (closes second half of #884)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'metadata-patch-session',
            { path: '/tmp/project', host: 'example' },
            null,
            'default'
        )
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger(
            'update-metadata',
            {
                sid: session.id,
                expectedVersion: session.metadataVersion,
                metadata: { lifecycleState: 'archived' }
            },
            () => {}
        )

        const sessionUpdated = webEvents.find((e) => e.type === 'session-updated')
        expect(sessionUpdated).toBeDefined()
        if (!sessionUpdated || sessionUpdated.type !== 'session-updated') return
        const data = sessionUpdated.data as { metadata?: { version: number; value: Record<string, unknown> }; updatedAt?: number } | undefined
        expect(data?.metadata?.version).toBe(session.metadataVersion + 1)
        // Merged value: original path/host preserved + new lifecycleState applied.
        expect(data?.metadata?.value).toMatchObject({
            path: '/tmp/project',
            host: 'example',
            lifecycleState: 'archived'
        })
        expect(typeof data?.updatedAt).toBe('number')
        // Same-ms create+update is common in unit tests; store still touches updated_at.
        expect(data?.updatedAt).toBeGreaterThanOrEqual(session.updatedAt)
    })

    it('emits a structured agentState patch on update-state RPC (closes second half of #884)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'agent-state-patch-session',
            { path: '/tmp', host: 'h' },
            null,
            'default'
        )
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger(
            'update-state',
            {
                sid: session.id,
                expectedVersion: session.agentStateVersion,
                agentState: { controlledByUser: true }
            },
            () => {}
        )

        const sessionUpdated = webEvents.find((e) => e.type === 'session-updated')
        expect(sessionUpdated).toBeDefined()
        if (!sessionUpdated || sessionUpdated.type !== 'session-updated') return
        const data = sessionUpdated.data as {
            agentState?: { version: number; value: { controlledByUser?: boolean } }
            updatedAt?: number
        } | undefined
        expect(data?.agentState?.version).toBe(session.agentStateVersion + 1)
        expect(data?.agentState?.value).toMatchObject({ controlledByUser: true })
        expect(typeof data?.updatedAt).toBe('number')
        // Same-ms create+update is common in unit tests; store still touches updated_at.
        expect(data?.updatedAt).toBeGreaterThanOrEqual(session.updatedAt)
    })

    it('stores, acknowledges and broadcasts answered requests without copied tool inputs', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('compact-completed', { path: '/tmp', host: 'h', flavor: 'claude' }, null, 'default')
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })
        const question = { questions: [{ question: 'Pick one', options: [{ label: 'A' }] }] }
        const asyncQuestion = { ...question, isBlocking: false }
        const plan = { plan: '# Steps' }
        const acks: unknown[] = []
        for (const [id, input] of [['call-ask', question], ['call-sync-rui', { ...question, isBlocking: true }]] as const) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            role: 'assistant',
                            content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input }]
                        }
                    }
                }
            })
        }

        socket.trigger('update-state', {
            sid: session.id,
            expectedVersion: session.agentStateVersion,
            agentState: {
                requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 2 } },
                completedRequests: {
                    'call-ask': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved', answers: { 0: ['A'] } },
                    'call-sync-rui': { tool: 'request_user_input', arguments: { ...question, isBlocking: true }, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' },
                    'call-async-rui': { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                    'call-fn-async-rui': { tool: 'functions.request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                    'call-acp-edit': { tool: 'Edit', arguments: { file_path: '/repo/file.ts', old_string: 'before', new_string: 'after' }, createdAt: 1, completedAt: 2, status: 'approved' },
                    'call-cursor-plan': { tool: 'CursorCreatePlan', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' },
                    'call-cursor-ask': { tool: 'CursorAskQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
                }
            }
        }, (response) => acks.push(response))

        const expected = {
            requests: { 'call-pending': { tool: 'AskUserQuestion', arguments: question, inputInTranscript: true, createdAt: 2 } },
            completedRequests: {
                'call-ask': { tool: 'AskUserQuestion', arguments: null, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved', answers: { 0: ['A'] } },
                'call-sync-rui': { tool: 'request_user_input', arguments: { ...question, isBlocking: true }, inputInTranscript: true, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-async-rui': { tool: 'request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                'call-fn-async-rui': { tool: 'functions.request_user_input', arguments: asyncQuestion, createdAt: 1, completedAt: 2, status: 'resolved' },
                'call-acp-edit': { tool: 'Edit', arguments: { file_path: '/repo/file.ts', old_string: 'before', new_string: 'after' }, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-cursor-plan': { tool: 'CursorCreatePlan', arguments: plan, createdAt: 1, completedAt: 2, status: 'approved' },
                'call-cursor-ask': { tool: 'CursorAskQuestion', arguments: question, createdAt: 1, completedAt: 2, status: 'approved' }
            }
        }
        expect(store.sessions.getSession(session.id)?.agentState).toEqual(expected)
        expect(acks).toEqual([{ result: 'success', version: session.agentStateVersion + 1, agentState: expected }])
        const cliUpdate = socket.roomEvents.find((entry) => entry.event === 'update')?.data as { body: { agentState: { value: unknown } } }
        expect(cliUpdate.body.agentState.value).toEqual(expected)
        const webUpdate = webEvents.find((event) => event.type === 'session-updated')
        expect((webUpdate?.data as { agentState?: { value: unknown } }).agentState?.value).toEqual(expected)
    })

    it('update-metadata broadcasts the merged value, not the pre-merge payload', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'broadcast-merged',
            {
                path: '/tmp/project',
                host: 'example',
                cursorSessionId: 'broadcast-survives'
            },
            null,
            'default'
        )
        const socket = new FakeSocket()

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })

        let ackResponse: unknown = null
        socket.trigger(
            'update-metadata',
            {
                sid: session.id,
                expectedVersion: session.metadataVersion,
                metadata: {
                    lifecycleState: 'archived',
                    archivedBy: 'cli',
                    archiveReason: 'Session crashed'
                }
            },
            (response) => {
                ackResponse = response
            }
        )

        // Ack: success and the version bumps; the persisted value carries the
        // merged metadata so other CLIs can update their cache to the truth.
        const ack = ackResponse as { result: string; version: number; metadata: unknown }
        expect(ack.result).toBe('success')
        const ackMetadata = ack.metadata as Record<string, unknown>
        expect(ackMetadata.cursorSessionId).toBe('broadcast-survives')
        expect(ackMetadata.path).toBe('/tmp/project')

        // Broadcast: the room event must carry the same merged value.
        const broadcast = socket.roomEvents.find((event) => event.event === 'update')
        expect(broadcast).toBeDefined()
        const broadcastBody = (broadcast?.data as { body: { metadata: { value: Record<string, unknown> } } }).body
        expect(broadcastBody.metadata.value.cursorSessionId).toBe('broadcast-survives')
        expect(broadcastBody.metadata.value.path).toBe('/tmp/project')
        expect(broadcastBody.metadata.value.lifecycleState).toBe('archived')
    })

    // Agent messages used to be stamped with
    // the hub's own Date.now() at receive time (see messages.ts addMessage),
    // ignoring the transcript's own jsonl timestamp entirely. During a burst
    // (e.g. resume replaying several transcript lines back-to-back), the CLI-side
    // processing/emit order does not always match the jsonl append order, so the
    // hub's arrival-time stamping could display messages out of jsonl order. The
    // fix is for agent messages to respect a client-provided `createdAt` (the
    // transcript entry's own timestamp) for BOTH created_at and invoked_at, so
    // getMessagesByPosition's existing COALESCE(invoked_at, created_at) sort
    // reproduces jsonl order regardless of arrival order.
    it('agent messages: display order follows client-provided createdAt (jsonl order), not hub arrival order', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('order-drift', {}, null, 'default')
        const socket = new FakeSocket()

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })

        // jsonl SSOT order is msg-1 (createdAt=1000) then msg-2 (createdAt=2000).
        // Simulate the burst/resume drift by having the hub receive msg-2 FIRST.
        socket.trigger('message', {
            sid: session.id,
            message: { role: 'agent', content: { type: 'output', data: { uuid: 'msg-2' } } },
            createdAt: 2000
        })
        socket.trigger('message', {
            sid: session.id,
            message: { role: 'agent', content: { type: 'output', data: { uuid: 'msg-1' } } },
            createdAt: 1000
        })

        const ordered = store.messages.getMessagesByPosition(session.id, 10)
        const uuids = ordered.map((m) => (m.content as { content: { data: { uuid: string } } }).content.data.uuid)
        expect(uuids).toEqual(['msg-1', 'msg-2'])
    })

it.each([
        ['codexImportedAt', 1234],
        ['supersededBySessionId', 'foreign-session'],
        ['opencodeClearOperation', { replacementSessionId: 'foreign-session', state: 'reserved', updatedAt: Date.now() }],
        ['opencodeForkPending', true],
        ['titleSuggestionAutoAttemptedAt', 1234],
        ['titleSuggestionTurn', { first: false, completed: true }],
        ['promptTitle', 'Forged title'],
        ['translateInput', true],
        ['jobsAcceptedFromSessionIds', ['foreign-session']],
        ['jobsTransferredToSessionId', 'foreign-session'],
        ['jobKeyRedirects', { 'foreign-session/beets': 'beets.foreign' }],
        ['groupLeaderId', 'foreign-session'],
    ] as const)(
        'ignores a forged hub-owned %s addition from CLI metadata',
        (field, forged) => {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession('forged-clear-link', { path: '/tmp/project' }, null, 'default')
            const socket = new FakeSocket()
            registerSessionHandlers(socket as unknown as CliSocketWithData, {
                store,
                resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
                emitAccessError: () => { throw new Error('unexpected access error') }
            })
            socket.trigger('update-metadata', {
                sid: session.id,
                expectedVersion: session.metadataVersion,
                metadata: {
                    path: '/tmp/project',
                    [field]: forged
                }
            }, () => {})
            expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata).not.toHaveProperty(field)
        }
    )

    it.each([
        ['replace', 'other-leader'],
        ['clear', null],
    ] as const)('keeps the hub-set group leader when CLI metadata tries to %s it', (_name, forged) => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(
            'group-member', { path: '/tmp/project', groupLeaderId: 'leader-1' }, null, 'default'
        )
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => { throw new Error('unexpected access error') }
        })
        socket.trigger('update-metadata', {
            sid: session.id,
            expectedVersion: session.metadataVersion,
            metadata: { path: '/tmp/project', groupLeaderId: forged }
        }, () => {})
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata)
            .toMatchObject({ groupLeaderId: 'leader-1' })
    })

    it('rejects malformed waiting without wiping prior metadata (#2616)', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('waiting-ingress', {
            path: '/tmp/project',
            host: 'h',
            lifecycleState: 'running',
            waiting: { since: 1_700_000_000_000, reason: 'watch CI on tip' },
        }, null, 'default')
        const socket = new FakeSocket()
        let reply: { result: string } | undefined
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({
                ok: true,
                value: store.sessions.getSessionByNamespace(session.id, 'default') as StoredSession,
            }),
            emitAccessError: () => { throw new Error('unexpected access error') }
        })
        socket.trigger('update-metadata', {
            sid: session.id,
            expectedVersion: session.metadataVersion,
            metadata: {
                path: '/tmp/project',
                host: 'h',
                // Missing required `since` — must fail closed before persist.
                waiting: { reason: 'watch CI' },
            },
        }, (ack: unknown) => { reply = ack as { result: string } })
        expect(reply).toEqual({ result: 'error' })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata).toMatchObject({
            path: '/tmp/project',
            waiting: { since: 1_700_000_000_000, reason: 'watch CI on tip' },
        })
    })

    it('preserves the hub-owned translateInput toggle across CLI metadata replacements', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('preserve-translate', {
            path: '/tmp/project', translateInput: true
        }, null, 'default')
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => { throw new Error('unexpected access error') }
        })
        socket.trigger('update-metadata', {
            sid: session.id,
            expectedVersion: session.metadataVersion,
            metadata: { path: '/tmp/project', translateInput: false }
        }, () => {})
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata)
            .toMatchObject({ translateInput: true })
    })

    it.each([1234, null])('preserves Codex import state %s across CLI bootstrap replacements', (codexImportedAt) => {
        const store = new Store(':memory:')
        try {
            const session = store.sessions.getOrCreateSession('preserve-import-state', {
                path: '/tmp/project', codexImportedAt
            }, null, 'default')
            const socket = new FakeSocket()
            registerSessionHandlers(socket as unknown as CliSocketWithData, {
                store,
                resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
                emitAccessError: () => { throw new Error('unexpected access error') }
            })
            socket.trigger('update-metadata', {
                sid: session.id,
                expectedVersion: session.metadataVersion,
                metadata: { path: '/tmp/project' }
            }, () => {})
            expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata)
                .toHaveProperty('codexImportedAt', codexImportedAt)
        } finally {
            store.close()
        }
    })

    it('preserves existing hub-owned clear and job-redirect metadata across CLI metadata updates', () => {
        const store = new Store(':memory:')
        const operation = { replacementSessionId: 'owned-target', state: 'completed', updatedAt: Date.now() }
        const session = store.sessions.getOrCreateSession('preserve-clear-link', {
            supersededBySessionId: 'owned-target',
            opencodeClearOperation: operation,
            opencodeForkPending: true,
            jobsAcceptedFromSessionIds: ['old-session'],
            jobsTransferredToSessionId: 'merge-target',
            jobKeyRedirects: { 'old-session/beets': 'beets.oldsess1' },
        }, null, 'default')
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => { throw new Error('unexpected access error') }
        })
        socket.trigger('update-metadata', {
            sid: session.id,
            expectedVersion: session.metadataVersion,
            metadata: {
                lifecycleState: 'archived',
                supersededBySessionId: 'forged-target', opencodeForkPending: false,
                opencodeClearOperation: { replacementSessionId: 'forged-target', state: 'reserved', updatedAt: 0 },
                jobsAcceptedFromSessionIds: ['forged-session'],
                jobsTransferredToSessionId: 'forged-target',
                jobKeyRedirects: { 'forged/beets': 'beets.forged' },
            }
        }, () => {})
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata).toMatchObject({
            supersededBySessionId: 'owned-target',
            opencodeClearOperation: operation,
            opencodeForkPending: true,
            jobsAcceptedFromSessionIds: ['old-session'],
            jobsTransferredToSessionId: 'merge-target',
            jobKeyRedirects: { 'old-session/beets': 'beets.oldsess1' },
            lifecycleState: 'archived',
        })
    })

    it('preserves the automatic title attempt marker across CLI metadata updates', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('preserve-auto-title-marker', {
            path: '/tmp/project',
            titleSuggestionAutoAttemptedAt: 1234,
            titleSuggestionTurn: { first: true, completed: false },
            promptTitle: 'Fix the login bug'
        }, null, 'default')
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => { throw new Error('unexpected access error') }
        })

        socket.trigger('update-metadata', {
            sid: session.id,
            expectedVersion: session.metadataVersion,
            metadata: { path: '/tmp/project', titleSuggestionAutoAttemptedAt: 9999, titleSuggestionTurn: { first: false, completed: true } }
        }, () => {})

        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.metadata).toMatchObject({
            titleSuggestionAutoAttemptedAt: 1234,
            titleSuggestionTurn: { first: true, completed: false },
            promptTitle: 'Fix the login bug'
        })
    })

    it('applies a refined TodoWrite snapshot merged into the same callId row', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('acp-todowrite-merge', {}, null, 'default')
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {}
        })
        const todoCall = (todos: Array<{ content: string; status: string }>) => ({
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data: { type: 'tool-call', callId: 'todo-1', name: 'TodoWrite', input: { todos }, status: 'in_progress' }
            }
        })
        const send = (content: unknown) => socket.trigger('message', { sid: session.id, message: content })

        send(todoCall([{ content: 'first', status: 'pending' }]))
        // The refined snapshot re-emits the same callId with a different valid
        // todos array; the merged row must feed the session's todo list too.
        send(todoCall([
            { content: 'first', status: 'completed' },
            { content: 'second', status: 'pending' }
        ]))

        const rows = store.messages.getAllMessages(session.id)
        expect(rows).toHaveLength(1)
        expect(store.sessions.getSession(session.id)?.todos).toEqual([
            { content: 'first', status: 'completed', priority: 'medium', id: '' },
            { content: 'second', status: 'pending', priority: 'medium', id: '' }
        ])
        store.close()
    })

    it('folds repeated ACP tool-call updates into one stored row and rebroadcasts the merged row', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('acp-toolcall-fold', {}, null, 'default')
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event)
        })
        const send = (content: unknown) => socket.trigger('message', { sid: session.id, message: content })

        send(toolCallContent('call-1', { input: { path: '/a' }, status: 'in_progress', nativeTitle: 'Reading /a' }))
        expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        send(toolCallContent('call-1', { status: 'in_progress' }))
        // The update replaces the row in place: no second row mid-stream.
        expect(store.messages.getAllMessages(session.id)).toHaveLength(1)
        send(toolCallContent('call-1', { status: 'completed' }))
        send(toolCallResultContent('call-1', 'done'))

        const rows = store.messages.getAllMessages(session.id)
        expect(rows).toHaveLength(2)

        const received = events.filter((event): event is Extract<SyncEvent, { type: 'message-received' }> => event.type === 'message-received')
        expect(received).toHaveLength(4)
        const firstId = received[0]!.message.id
        const firstSeq = received[0]!.message.seq
        // Every update is broadcast under the FIRST row's id/seq so live
        // clients replace the row in place instead of appending a duplicate.
        expect(received[1]!.message.id).toBe(firstId)
        expect(received[1]!.message.seq).toBe(firstSeq)
        expect(received[2]!.message.id).toBe(firstId)
        expect(received[2]!.message.seq).toBe(firstSeq)
        // The result stays its own row with its own id.
        expect(received[3]!.message.id).not.toBe(firstId)
        // The final broadcast of the call carries the merged content.
        const mergedData = (received[2]!.message.content as { content: { data: Record<string, unknown> } }).content.data
        expect(mergedData.input).toEqual({ path: '/a' })
        expect(mergedData.nativeTitle).toBe('Reading /a')
        expect(mergedData.status).toBe('completed')

        // The session-room socket broadcast re-emits the same existing id/seq.
        const roomUpdates = socket.roomEvents.filter(event => event.event === 'update')
        expect(roomUpdates).toHaveLength(4)
        const updatedBody = (roomUpdates[1]!.data as {
            body: { t: string; message: { id: string; seq: number | null; content: unknown } }
        }).body
        expect(updatedBody.t).toBe('new-message')
        expect(updatedBody.message.id).toBe(firstId)
        expect(updatedBody.message.seq).toBe(firstSeq)
        expect((updatedBody.message.content as { content: { data: Record<string, unknown> } }).content.data.status).toBe('in_progress')
        store.close()
    })
})

describe('updates sent without an acknowledgement', () => {
    function registered() {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('ackless-update', { path: '/tmp', host: 'h' }, null, 'default')
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            }
        })
        return { store, session, socket }
    }

    // A client that leaves out the acknowledgement is wrong; each of these used to throw inside the
    // socket handler, which ends the hub process.
    it('are applied all the same: update-state and update-metadata', () => {
        const { store, session, socket } = registered()

        expect(() => socket.trigger('update-state', {
            sid: session.id,
            expectedVersion: session.agentStateVersion,
            agentState: { controlledByUser: true }
        })).not.toThrow()
        expect(() => socket.trigger('update-metadata', {
            sid: session.id,
            expectedVersion: session.metadataVersion,
            metadata: { path: '/elsewhere', host: 'h' }
        })).not.toThrow()

        const after = store.sessions.getSession(session.id)
        expect(after?.agentState).toMatchObject({ controlledByUser: true })
        expect(after?.metadata).toMatchObject({ path: '/elsewhere' })
    })

    it('are refused without throwing when the payload is malformed or the version is stale', () => {
        const { store, session, socket } = registered()

        expect(() => socket.trigger('update-state', {})).not.toThrow()
        expect(() => socket.trigger('update-metadata', {})).not.toThrow()
        expect(() => socket.trigger('update-state', {
            sid: session.id,
            expectedVersion: 99,
            agentState: { controlledByUser: true }
        })).not.toThrow()

        expect(store.sessions.getSession(session.id)?.agentState).toBeNull()
    })
})

describe('backfilled tool-call pair storage', () => {
    function rewindOperation(phase: string) {
        return {
            operationId: 'op-1',
            nativeSessionId: 'native-1',
            workerId: 'worker-1',
            requestedLocalId: 'boundary-1',
            nativeMessageId: 'native-msg-1',
            cutoffSeq: 1,
            sourceEpoch: 0,
            sourceMaxSeq: 4,
            reservationVersion: 1,
            sourceTranscriptHash: 'a'.repeat(64),
            phase
        }
    }

    // The resolve stub reads the live row on every call, like the production
    // fresh resolve: the fence must see a reservation written after the
    // session was created.
    function harness(tag: string, phase?: string) {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(tag, {}, null, 'default')
        if (phase !== undefined) {
            const current = store.sessions.getSessionByNamespace(session.id, 'default')!
            store.sessions.updateSessionMetadata(session.id, { opencodeRewind: rewindOperation(phase) }, current.metadataVersion, 'default')
        }
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: store.sessions.getSessionByNamespace(session.id, 'default') as StoredSession }),
            emitAccessError: () => { throw new Error('unexpected access error') },
            onWebappEvent: event => events.push(event)
        })
        return { store, session, socket, events }
    }

    function backfillEnvelope(data: unknown): unknown {
        return {
            role: 'agent',
            content: {
                type: AGENT_MESSAGE_PAYLOAD_TYPE,
                data
            },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true }
        }
    }

    function pairFor(sid: string, callCreatedAt: number, resultCreatedAt: number, callId = 'call-1'): {
        sid: string
        call: unknown
        result: unknown
        callLocalId: string
        resultLocalId: string
        callCreatedAt: number
        resultCreatedAt: number
        nativeMessageId?: string
    } {
        return {
            sid,
            call: backfillEnvelope({ type: 'tool-call', callId, name: 'shell', input: { command: 'echo hi' }, status: 'completed' }),
            result: backfillEnvelope({ type: 'tool-call-result', callId, output: 'done' }),
            callLocalId: `opencode-backfill:${callId}:call`,
            resultLocalId: `opencode-backfill:${callId}:result`,
            callCreatedAt,
            resultCreatedAt,
            nativeMessageId: 'native-msg-1'
        }
    }

    it.each(['reserved', 'prepared', 'unknown'])('defers the pair while the rewind is %s', phase => {
        const { store, session, socket } = harness('backfill-defer', phase)
        const acks: unknown[] = []
        const createdAt = Date.now() - 1000
        socket.trigger('backfill-tool-call', pairFor(session.id, createdAt, createdAt + 100), ack => acks.push(ack))

        // The pair is fenced: acknowledged as deferred, never stored, and
        // not broadcast — the CLI retries it once the rewind settles.
        expect(acks).toEqual([{ result: 'deferred' }])
        expect(store.messages.getAllMessages(session.id)).toHaveLength(0)
        expect(socket.roomEvents).toHaveLength(0)
        store.close()
    })

    it.each([
        ['committed', 'committed' as const],
        ['rejected', 'rejected' as const],
        ['absent', undefined]
    ])('stores the pair and acks it stored when the rewind is %s', (_name, phase) => {
        const { store, session, socket, events } = harness('backfill-store', phase)
        const acks: unknown[] = []
        const createdAt = Date.now() - 5000
        socket.trigger('backfill-tool-call', pairFor(session.id, createdAt, createdAt + 100), ack => acks.push(ack))

        expect(acks).toEqual([{ result: 'stored' }])
        const rows = store.messages.getAllMessages(session.id)
        expect(rows).toHaveLength(2)
        // The local ids are only resend keys: the CLI never emits the
        // messages-consumed ack that flips invoked_at for a localId row, so
        // both rows are stored already invoked at their stamped createdAt —
        // like a localId-less insert — instead of sitting queued forever.
        expect(rows[0]!.invokedAt).toBe(createdAt)
        expect(rows[1]!.invokedAt).toBe(createdAt + 100)
        expect(store.messages.getUninvokedLocalMessages(session.id)).toHaveLength(0)
        // The marker is part of the stored content, not stripped on the way
        // in: the rows stay self-describing as backfill provenance.
        expect(rows[0]!.content).toMatchObject({ meta: { isBackfilledToolCall: true, nativeMessageId: 'native-msg-1' } })
        expect(rows[1]!.content).toMatchObject({ meta: { isBackfilledToolCall: true, nativeMessageId: 'native-msg-1' } })
        // Both rows were published after the commit: one room update and one
        // webapp message-received event each.
        expect(socket.roomEvents.filter(event => event.event === 'update')).toHaveLength(2)
        expect(events.filter(event => event.type === 'message-received')).toHaveLength(2)
        store.close()
    })

    it('stores neither row when the second insert fails', () => {
        const { store, session, socket } = harness('backfill-atomic')
        // Fail the second messages insert at the database level: the pair's
        // transaction must roll the first row back too — a call can never
        // sit in the transcript without its result.
        const db = (store as unknown as { db: Database }).db
        db.exec(`
            CREATE TRIGGER fail_second_backfill_row
            BEFORE INSERT ON messages
            WHEN (SELECT count(*) FROM messages) >= 1
            BEGIN
                SELECT RAISE(ABORT, 'forced second backfill row failure');
            END
        `)
        const acks: unknown[] = []
        const createdAt = Date.now() - 1000

        expect(() => socket.trigger('backfill-tool-call', pairFor(session.id, createdAt, createdAt + 100), ack => acks.push(ack))).not.toThrow()

        // The storage failure is swallowed without an acknowledgement: the
        // CLI's pair stays unconfirmed and is resent later. Neither half is
        // stored, and nothing is published.
        expect(acks).toEqual([])
        expect(store.messages.getAllMessages(session.id)).toHaveLength(0)
        expect(socket.roomEvents).toHaveLength(0)
        store.close()
    })

    it('acks a resent pair stored once and stores nothing new', () => {
        const { store, session, socket } = harness('backfill-resend-once')
        // The CLI resends a pair whose acknowledgement was lost under the
        // SAME local ids: the (session, localId) pairs store once, and the
        // resend is acknowledged stored so the CLI stops retrying.
        const createdAt = Date.now() - 1000
        const acks: unknown[] = []
        socket.trigger('backfill-tool-call', pairFor(session.id, createdAt, createdAt + 100), ack => acks.push(ack))
        socket.trigger('backfill-tool-call', pairFor(session.id, createdAt, createdAt + 100), ack => acks.push(ack))

        expect(acks).toEqual([{ result: 'stored' }, { result: 'stored' }])
        expect(store.messages.getAllMessages(session.id)).toHaveLength(2)
        // The resend stored nothing new, so it publishes nothing.
        expect(socket.roomEvents).toHaveLength(2)
        store.close()
    })

    it('inserts the result when only the call row already exists', () => {
        const { store, session, socket } = harness('backfill-call-only')
        // A half-stored legacy state: only the call row exists, under the
        // pair's own call local id. The resent pair inserts the result
        // alongside it instead of orphaning it.
        const createdAt = Date.now() - 1000
        const pair = pairFor(session.id, createdAt, createdAt + 100)
        store.messages.addMessage(session.id, pair.call, pair.callLocalId, undefined, pair.callCreatedAt, undefined, { invokedAtInsert: true })
        const acks: unknown[] = []

        socket.trigger('backfill-tool-call', pair, ack => acks.push(ack))

        expect(acks).toEqual([{ result: 'stored' }])
        const rows = store.messages.getAllMessages(session.id)
        expect(rows).toHaveLength(2)
        expect(rows[1]!.invokedAt).toBe(createdAt + 100)
        // Only the newly inserted result row is published.
        expect(socket.roomEvents).toHaveLength(1)
        store.close()
    })

    it('leaves an unmarked local-id message on the queued ack path', () => {
        const { store, session, socket } = harness('backfill-unmarked-invoked')
        socket.trigger('message', {
            sid: session.id,
            message: toolCallResultContent('call-1', 'done'),
            localId: 'opencode-backfill:call-1:result',
            createdAt: Date.now() - 1000
        })

        // The invoked-at-insert behavior belongs to the backfill pair event
        // only: an ordinary row with a localId keeps the queued (uninvoked)
        // ack path.
        const rows = store.messages.getAllMessages(session.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]!.invokedAt).toBeNull()
        store.close()
    })
})

describe('a backfill pair whose acknowledgement is not a function', () => {
    function harness(tag: string, phase?: string) {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession(tag, {}, null, 'default')
        if (phase !== undefined) {
            const current = store.sessions.getSessionByNamespace(session.id, 'default')!
            const operation = {
                operationId: 'op-1',
                nativeSessionId: 'native-1',
                workerId: 'worker-1',
                requestedLocalId: 'boundary-1',
                nativeMessageId: 'native-msg-1',
                cutoffSeq: 1,
                sourceEpoch: 0,
                sourceMaxSeq: 4,
                reservationVersion: 1,
                sourceTranscriptHash: 'a'.repeat(64),
                phase
            }
            store.sessions.updateSessionMetadata(session.id, { opencodeRewind: operation }, current.metadataVersion, 'default')
        }
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: store.sessions.getSessionByNamespace(session.id, 'default') as StoredSession }),
            emitAccessError: () => { throw new Error('unexpected access error') }
        })
        return { store, session, socket }
    }

    // The acknowledgement is the client's to send; a non-function second
    // argument must not throw inside the handler in either branch (same
    // guard as the metadata handler), it must not take the hub down.
    const notAFunction = 'not-a-function' as unknown as (response: unknown) => void

    function pairFor(sid: string): { sid: string; call: unknown; result: unknown; callLocalId: string; resultLocalId: string; callCreatedAt: number; resultCreatedAt: number; nativeMessageId: string } {
        const callId = 'call-1'
        return {
            sid,
            call: {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: { type: 'tool-call', callId, name: 'shell', input: { command: 'echo hi' }, status: 'completed' }
                },
                meta: { sentFrom: 'cli', isBackfilledToolCall: true }
            },
            result: {
                role: 'agent',
                content: {
                    type: AGENT_MESSAGE_PAYLOAD_TYPE,
                    data: { type: 'tool-call-result', callId, output: 'done' }
                },
                meta: { sentFrom: 'cli', isBackfilledToolCall: true }
            },
            callLocalId: `opencode-backfill:${callId}:call`,
            resultLocalId: `opencode-backfill:${callId}:result`,
            callCreatedAt: Date.now() - 1000,
            resultCreatedAt: Date.now() - 900,
            nativeMessageId: 'native-msg-1'
        }
    }

    it('is stored and broadcast normally on the stored branch', () => {
        const { store, session, socket } = harness('backfill-ack-stored-not-function')

        expect(() => socket.trigger('backfill-tool-call', pairFor(session.id), notAFunction)).not.toThrow()

        expect(store.messages.getAllMessages(session.id)).toHaveLength(2)
        // The broadcast still goes out: the invalid ack must not stop the
        // live update after the rows are stored.
        expect(socket.roomEvents).toHaveLength(2)
        store.close()
    })

    it('is dropped without throwing on the deferred branch', () => {
        const { store, session, socket } = harness('backfill-ack-deferred-not-function', 'reserved')

        expect(() => socket.trigger('backfill-tool-call', pairFor(session.id), notAFunction)).not.toThrow()

        // The fence still drops the pair: never stored, never broadcast.
        expect(store.messages.getAllMessages(session.id)).toHaveLength(0)
        expect(socket.roomEvents).toHaveLength(0)
        store.close()
    })
})
