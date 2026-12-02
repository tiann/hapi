import { describe, expect, it, mock } from 'bun:test'
import { AGENT_MESSAGE_PAYLOAD_TYPE } from '@hapi/protocol'
import type { Server } from 'socket.io'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, type StoredSession } from '../../../store'
import { DEFAULT_SESSION_IDLE_TIMEOUT_MS } from '../../../sync/sessionIdle'
import { MessageService } from '../../../sync/messageService'
import { EventPublisher } from '../../../sync/eventPublisher'
import { SSEManager } from '../../../sse/sseManager'
import { VisibilityTracker } from '../../../visibility/visibilityTracker'
import { SyncEngine, type SyncEvent } from '../../../sync/syncEngine'
import { RpcRegistry } from '../../rpcRegistry'
import type { CliSocketWithData } from '../../socketTypes'
import { clearProvisionalPlacements, getProvisionalPlacementSessionCount, pruneExpiredProvisionalPlacements, registerSessionHandlers, type SessionHandlersDeps } from './sessionHandlers'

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

it('relays a provisional steer placement at hub receipt time, ignoring the runner clock', () => {
    const originalDateNow = Date.now
    Date.now = () => 10_000
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('provisional-relay', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'fix it' }
        }, 'steer-1', undefined, 9_000)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })
        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-1'], placedAt: 9_500 })

        expect(events).toContainEqual({
            type: 'messages-provisional', sessionId: session.id, localIds: ['steer-1'], placedAt: 10_000
        })
        expect(store.messages.getAllMessages(session.id).find(message => message.localId === 'steer-1')?.invokedAt).toBeNull()
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('stamps a consumed steer at hub receipt time when no provisional placement exists', () => {
    const originalDateNow = Date.now
    Date.now = () => 10_000
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('placed-ack', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'and format' }
        }, 'steer-2', undefined, 9_000)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-2'], placedAt: 9_500, steered: true })

        expect(store.messages.getAllMessages(session.id).find(message => message.localId === 'steer-2')?.invokedAt).toBe(10_000)
        expect(events.find(event => event.type === 'messages-consumed')).toMatchObject({ invokedAt: 10_000, steered: true })
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('keeps a placed steer consumed when an unplaced id shares the same millisecond', () => {
    const originalDateNow = Date.now
    Date.now = () => 10_000
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('mixed-placed-unplaced', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'placed' }
        }, 'steer-placed', undefined, 9_000)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'unplaced' }
        }, 'steer-unplaced', undefined, 9_001)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-placed'], placedAt: 1_000 })
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-placed', 'steer-unplaced'], steered: true })

        const messages = store.messages.getAllMessages(session.id)
        expect(messages.find(message => message.localId === 'steer-placed')?.invokedAt).toBe(10_000)
        expect(messages.find(message => message.localId === 'steer-unplaced')?.invokedAt).toBe(10_000)
        const consumed = events.filter(event => event.type === 'messages-consumed')
        expect(consumed).toHaveLength(1)
        expect(consumed[0]).toMatchObject({ localIds: ['steer-placed', 'steer-unplaced'], invokedAt: 10_000, steered: true })
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('places a confirmed steer after earlier drained output at the same hub timestamp', () => {
    const originalDateNow = Date.now
    Date.now = () => 10_000
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('steer-after-output', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'agent', content: { type: 'text', text: 'drained output' }
        }, undefined, undefined, 10_000)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer' }
        }, 'steer-late', undefined, 9_000)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-late'], placedAt: 1_000 })
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-late'], steered: true })

        const messages = store.messages.getAllMessages(session.id)
        const output = messages.find(message => (message.content as any)?.role === 'agent')
        const steer = messages.find(message => message.localId === 'steer-late')
        expect(store.messages.getMessagesByPosition(session.id, 10).map(row => row.id))
            .toEqual([output!.id, steer!.id])
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('keeps fixed-clock output on both sides of a late-confirmed steer under the legacy cursor key', () => {
    const originalDateNow = Date.now
    Date.now = () => 10_000
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('fixed-clock-steer', { flavor: 'agy' }, null, 'default')
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event)
        })
        const steer = store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer' }
        }, 'fixed-clock', undefined, 9_000)
        const output = (value: string) => {
            socket.trigger('message', {
                sid: session.id, message: reasoningContent(value, value, false),
                ...(value === 'pre' ? { localId: 'agent-event-without-ack' } : {})
            })
            return store.messages.getAllMessages(session.id).at(-1)!
        }
        const pre = output('pre')
        socket.trigger('messages-provisional', { sid: session.id, localIds: ['fixed-clock'], placedAt: 1_000 })
        const post = output('post')
        const epoch = store.messages.getMessageEpoch(session.id)
        const service = new MessageService(store, {} as Server, new EventPublisher({ broadcast() {} } as never, () => undefined))
        const prior = service.getMessagesPage(session.id, { limit: 10 })
        const observedTail = { at: prior.page.snapshotHeadAt!, seq: prior.page.snapshotHeadSeq! }
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['fixed-clock'], steered: true })

        const confirmed = store.messages.getMessageById(session.id, steer.id)!
        const position = (row: typeof steer) => ({ at: row.invokedAt ?? row.createdAt, seq: row.seq })
        const clientCursor = position(confirmed)
        expect(clientCursor).toEqual({ at: 10_001, seq: steer.seq })
        expect(post.createdAt).toBe(10_001)
        expect(store.messages.getMessagesByPosition(session.id, 10).map(row => row.id))
            .toEqual([pre.id, steer.id, post.id])
        expect(store.messages.getMessagesByPosition(session.id, 1, clientCursor).map(row => row.id)).toEqual([pre.id])
        expect(store.messages.getMessagesAfterPosition(session.id, 1, clientCursor).map(row => row.id)).toEqual([post.id])
        const refetch = service.getMessagesPage(session.id, { limit: 2 })
        expect(refetch.messages.map(row => row.id)).toEqual([pre.id, steer.id, post.id])
        const serverCursor = { at: refetch.page.nextBeforeAt!, seq: refetch.page.nextBeforeSeq! }
        expect(clientCursor).toEqual(serverCursor)
        for (const cursor of [clientCursor, serverCursor]) {
            expect(service.getMessagesPage(session.id, { limit: 1, before: cursor }).messages.map(row => row.id))
                .toEqual([pre.id])
            expect(service.getMessagesPage(session.id, { limit: 1, after: cursor }).messages.map(row => row.id))
                .toEqual([post.id])
        }
        expect(observedTail).toEqual(position(post))
        expect(store.messages.getMessageEpoch(session.id)).toBe(epoch + 1)
        expect(service.getMessagesPage(session.id, { limit: 10, after: observedTail, epoch }))
            .toMatchObject({ page: { reset: true }, messages: [{ id: pre.id }, { id: steer.id }, { id: post.id }] })
        expect(events.filter(event => event.type === 'messages-invalidated')).toHaveLength(1)

        const duplicateEpoch = store.messages.getMessageEpoch(session.id)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'unplaced' }
        }, 'unplaced', undefined, 9_100)
        socket.trigger('messages-consumed', {
            sid: session.id, localIds: ['fixed-clock', 'unplaced', 'fixed-clock', 'absent'], steered: true
        })
        expect(events.filter(event => event.type === 'messages-consumed').slice(-2)).toMatchObject([
            { localIds: ['fixed-clock'], invokedAt: 10_001 },
            { localIds: ['unplaced'], invokedAt: 10_000 }
        ])
        expect(store.messages.getMessageEpoch(session.id)).toBe(duplicateEpoch + 1)
        expect(events.filter(event => event.type === 'messages-invalidated')).toHaveLength(1)
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it.each(['cancelled', 'retried'] as const)('promotes the placement when a %s RPC finds the steer consumed', async operation => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('rpc-consumed-placement', {}, null, 'default')
        const steer = store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer' }
        }, 'rpc-steer')
        const client = new FakeSocket()
        const events: SyncEvent[] = []
        const io = {
            of: () => ({
                adapter: { rooms: { get: () => new Set(['cli']) } },
                to: () => ({ timeout: () => ({ emit: (_name: string, _value: unknown, ack: Function) =>
                    ack(null, [{ consumed: true }]) }) })
            })
        } as unknown as Server
        const publisher = new EventPublisher({ broadcast: (event: SyncEvent) => events.push(event) } as never, () => undefined)
        const service = new MessageService(store, io, publisher)
        registerSessionHandlers(client as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {}
        })
        client.trigger('messages-steer-state', { sid: session.id, localIds: ['rpc-steer'], state: 'dispatching' })
        client.trigger('messages-provisional', { sid: session.id, localIds: ['rpc-steer'], placedAt: 1_000 })
        now = 20_000
        const result = operation === 'cancelled'
            ? await service.cancelQueuedMessage(session.id, steer.id)
            : await service.retryIndeterminateMessage(session.id, steer.id)
        expect(result.status).toBe('invoked')
        expect(store.messages.getMessageById(session.id, steer.id)?.invokedAt).toBe(10_000)
        expect(events).toContainEqual({
            type: 'messages-consumed', sessionId: session.id, localIds: ['rpc-steer'], invokedAt: 10_000, steered: true
        })
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('keeps a busy Cancel eligible for a matching steer confirmation', async () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const metadata = { flavor: 'agy', machineId: 'machine', hostPid: 11, hostStartMarker: 'start' }
        const session = store.sessions.getOrCreateSession('busy-cancel-confirmation', metadata, null, 'default')
        const steer = store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer' }
        }, 'busy-cancel-steer')
        const attempt = { owner: JSON.stringify(['machine', 11, 'start']), seq: 1 }
        const payload = { sid: session.id, localIds: ['busy-cancel-steer'], attempt }
        const client = new FakeSocket()
        const events: SyncEvent[] = []
        const io = {
            of: () => ({
                adapter: { rooms: { get: () => new Set(['cli']) } },
                to: () => ({ timeout: () => ({ emit: (_name: string, _value: unknown, ack: Function) =>
                    ack(null, [{ removed: false, inFlight: true, agyOwner: attempt.owner }]) }) })
            })
        } as unknown as Server
        const publisher = new EventPublisher({ broadcast: (event: SyncEvent) => events.push(event) } as never, () => undefined)
        const service = new MessageService(store, io, publisher)
        registerSessionHandlers(client as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event)
        })
        const dispatchAck = mock((_response: unknown) => {})
        client.trigger('messages-steer-state', { ...payload, state: 'dispatching' }, dispatchAck)
        expect(dispatchAck).toHaveBeenCalledWith({ ok: true })
        client.trigger('messages-provisional', { ...payload, placedAt: 1_000 })

        now = 20_000
        expect(await service.cancelQueuedMessage(session.id, steer.id)).toEqual({
            status: 'busy', localId: 'busy-cancel-steer'
        })
        client.trigger('messages-consumed', { ...payload, steered: true })

        const confirmed = store.messages.getMessageById(session.id, steer.id)
        expect(confirmed?.invokedAt).not.toBeNull()
        expect(events).toContainEqual(expect.objectContaining({
            type: 'messages-consumed', sessionId: session.id,
            localIds: ['busy-cancel-steer'], invokedAt: confirmed?.invokedAt, steered: true
        }))
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it.each(['an acknowledgement timeout', 'a lost reply'] as const)('keeps an unacknowledged Cancel eligible for confirmation after %s', async acknowledgement => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const metadata = { flavor: 'agy', machineId: 'machine', hostPid: 11, hostStartMarker: 'start' }
        const session = store.sessions.getOrCreateSession('unacknowledged-cancel-confirmation', metadata, null, 'default')
        const steer = store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer' }
        }, 'unacknowledged-cancel-steer')
        const attempt = { owner: JSON.stringify(['machine', 11, 'start']), seq: 1 }
        const payload = { sid: session.id, localIds: ['unacknowledged-cancel-steer'], attempt }
        const client = new FakeSocket()
        const events: SyncEvent[] = []
        const io = {
            of: () => ({
                adapter: { rooms: { get: () => new Set(['cli']) } },
                to: () => ({ timeout: () => ({ emit: (_name: string, _value: unknown, ack: Function) => {
                    if (acknowledgement === 'an acknowledgement timeout') ack(new Error('operation has timed out'), [])
                    else ack(null, [])
                } }) })
            })
        } as unknown as Server
        const publisher = new EventPublisher({ broadcast: (event: SyncEvent) => events.push(event) } as never, () => undefined)
        const service = new MessageService(store, io, publisher)
        registerSessionHandlers(client as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event)
        })
        const dispatchAck = mock((_response: unknown) => {})
        client.trigger('messages-steer-state', { ...payload, state: 'dispatching' }, dispatchAck)
        expect(dispatchAck).toHaveBeenCalledWith({ ok: true })
        client.trigger('messages-provisional', { ...payload, placedAt: 1_000 })

        now = 20_000
        expect(await service.cancelQueuedMessage(session.id, steer.id)).toEqual({
            status: 'busy', localId: 'unacknowledged-cancel-steer'
        })
        expect(store.messages.lookupQueuedMessage(session.id, steer.id).status).toBe('dispatching')
        expect(store.messages.getAgySteerAttempt(session.id, 'unacknowledged-cancel-steer')).toMatchObject({
            ...attempt, pending: true, placedAt: null
        })
        expect(events).toContainEqual({
            type: 'messages-indeterminate', sessionId: session.id, localIds: ['unacknowledged-cancel-steer'],
            dispatching: true, placementRevoked: true
        })

        client.trigger('messages-consumed', { ...payload, steered: true })

        const confirmed = store.messages.getMessageById(session.id, steer.id)
        expect(confirmed?.invokedAt).not.toBeNull()
        expect(events).toContainEqual(expect.objectContaining({
            type: 'messages-consumed', sessionId: session.id,
            localIds: ['unacknowledged-cancel-steer'], invokedAt: confirmed?.invokedAt, steered: true
        }))
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('reuses the hub-normalized placement when the hub clock advances before confirmation', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('skew-placement', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'fix it' }
        }, 'steer-skew', undefined, 9_000)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-skew'], placedAt: 99_000 })
        expect(events.find(event => event.type === 'messages-provisional')).toMatchObject({ placedAt: 10_000 })

        now = 20_000
        const reply = store.messages.addMessage(session.id, {
            role: 'agent', content: { type: 'text', text: 'working on it' }
        }, undefined, undefined, 15_000)
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-skew'], placedAt: 99_000, steered: true })

        expect(reply.createdAt).toBe(15_000)
        expect(events.find(event => event.type === 'messages-consumed')).toMatchObject({ invokedAt: 10_000 })
        expect(store.messages.getAllMessages(session.id).find(message => message.localId === 'steer-skew')?.invokedAt).toBe(10_000)
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('places a slow runner clock steer at hub receipt time between earlier output and the reply', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('slow-clock-placement', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'agent', content: { type: 'text', text: 'earlier output' }
        }, undefined, undefined, 1_000)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'fix it' }
        }, 'steer-slow', undefined, 1_000)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-slow'], placedAt: 1_000 })
        now = 20_000
        const reply = store.messages.addMessage(session.id, {
            role: 'agent', content: { type: 'text', text: 'working on it' }
        }, undefined, undefined, 15_000)
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-slow'], placedAt: 1_000, steered: true })

        const invokedAt = (events.find(event => event.type === 'messages-consumed') as { invokedAt: number }).invokedAt
        expect(invokedAt).toBe(10_000)
        expect(invokedAt).toBeGreaterThan(1_000)
        expect(invokedAt).toBeLessThan(reply.createdAt)
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('keeps a provisional placement when confirmation arrives on a second socket after a reply', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('reconnect-placement', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'fix it' }
        }, 'steer-reconnect', undefined, 1_000)
        const first = new FakeSocket()
        const second = new FakeSocket()
        const events: SyncEvent[] = []
        const deps: SessionHandlersDeps = {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        }
        registerSessionHandlers(first as unknown as CliSocketWithData, deps)
        registerSessionHandlers(second as unknown as CliSocketWithData, deps)

        first.trigger('messages-provisional', { sid: session.id, localIds: ['steer-reconnect'], placedAt: 1_000 })
        now = 20_000
        const reply = store.messages.addMessage(session.id, {
            role: 'agent', content: { type: 'text', text: 'working on it' }
        }, undefined, undefined, 15_000)
        second.trigger('messages-steer-state', { sid: session.id, localIds: ['steer-reconnect'], state: 'dispatching' })
        second.trigger('messages-consumed', { sid: session.id, localIds: ['steer-reconnect'], placedAt: 1_000, steered: true })

        const invokedAt = (events.find(event => event.type === 'messages-consumed') as { invokedAt: number }).invokedAt
        expect(invokedAt).toBe(10_000)
        expect(invokedAt).toBeLessThan(reply.createdAt)
        expect(store.messages.getAllMessages(session.id).find(message => message.localId === 'steer-reconnect')?.invokedAt).toBe(10_000)
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('expires a provisional placement after the hub idle window', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('expired-placement', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'fix it' }
        }, 'steer-expired', undefined, 1_000)
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-expired'], placedAt: 1_000 })
        now = 10_000 + DEFAULT_SESSION_IDLE_TIMEOUT_MS + 1
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-expired'], placedAt: 1_000 })

        expect(events.find(event => event.type === 'messages-consumed')).toMatchObject({ invokedAt: now })
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it.each([
    ['without an attempt record', false],
    ['with an attempt record', true]
] as const)('reconciles a lost pre-dispatch request %s', (_label, recorded) => {
    const store = new Store(':memory:')
    try {
        const metadata = { flavor: 'agy', machineId: 'machine', hostPid: 11, hostStartMarker: 'start' }
        const session = store.sessions.getOrCreateSession('pre-dispatch-reconciliation', metadata, null, 'default')
        const steer = store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer' }
        }, 'pre-dispatch-steer')
        const attempt = { owner: JSON.stringify(['machine', 11, 'start']), seq: 1 }
        const payload = { sid: session.id, localIds: ['pre-dispatch-steer'], attempt }
        const client = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(client as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event)
        })
        if (recorded) client.trigger('messages-steer-state', { ...payload, state: 'dispatching' })

        const acknowledgement = mock((_response: unknown) => {})
        client.trigger('messages-indeterminate', { ...payload, preDispatch: true }, acknowledgement)

        const status = recorded ? 'indeterminate' : 'queued'
        expect(acknowledgement).toHaveBeenCalledWith({ status })
        expect(store.messages.lookupQueuedMessage(session.id, steer.id).status).toBe(status)
        expect(events.filter(event => event.type === 'messages-indeterminate' && !event.dispatching)).toHaveLength(recorded ? 1 : 0)
    } finally {
        store.close()
    }
})

it('fences old agy attempts after reconnect, expiry, requeue, and owner replacement', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const firstMetadata = { flavor: 'agy', machineId: 'machine', hostPid: 11, hostStartMarker: 'start-one' }
        let session = store.sessions.getOrCreateSession('modern-steer', firstMetadata, null, 'default')
        const steer = store.messages.addMessage(session.id, { role: 'user', content: 'hold' }, 'modern-steer')
        const events: SyncEvent[] = []
        const connect = () => {
            const socket = new FakeSocket()
            registerSessionHandlers(socket as unknown as CliSocketWithData, {
                store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
                onWebappEvent: event => events.push(event)
            })
            return socket
        }
        const initial = connect()
        const reconnect = connect()
        const old = { owner: JSON.stringify(['machine', 11, 'start-one']), seq: 1 }
        const second = { ...old, seq: 2 }
        const nextOwner = { owner: JSON.stringify(['machine', 12, 'start-two']), seq: 1 }
        const event = (attempt: typeof old) => ({ sid: session.id, localIds: ['modern-steer'], attempt })
        const dispatch = (socket: FakeSocket, attempt: typeof old) => {
            const ack = mock((_response: unknown) => {})
            socket.trigger('messages-steer-state', { ...event(attempt), state: 'dispatching' }, ack)
            return ack.mock.calls.at(-1)?.[0]
        }
        expect(dispatch(initial, old)).toEqual({ ok: true })
        initial.trigger('messages-provisional', { ...event(old), placedAt: 1 })
        expect(dispatch(reconnect, old)).toEqual({ ok: true })
        expect(events.filter(event => event.type === 'messages-indeterminate')).toHaveLength(1)
        now += DEFAULT_SESSION_IDLE_TIMEOUT_MS + 1
        expect(store.messages.expireAgySteerPlacements(now)).toEqual([{ sessionId: session.id, localId: 'modern-steer' }])
        reconnect.trigger('messages-provisional', { ...event(old), placedAt: 2 })
        expect(events.filter(event => event.type === 'messages-provisional')).toHaveLength(1)
        reconnect.trigger('messages-indeterminate', event(old))
        expect(store.messages.lookupQueuedMessage(session.id, steer.id).status).toBe('indeterminate')
        store.messages.setMessagesDeliveryState(session.id, ['modern-steer'], 'queued')
        expect(dispatch(reconnect, old)).toEqual({ ok: false })
        expect(dispatch(reconnect, second)).toEqual({ ok: true })
        reconnect.trigger('messages-consumed', { ...event(old), steered: true })
        expect(store.messages.getMessageById(session.id, steer.id)?.invokedAt).toBeNull()
        expect(store.messages.getAgySteerAttempt(session.id, 'modern-steer')).toMatchObject(second)

        store.messages.markDispatchingMessagesIndeterminate(session.id)
        session = {
            ...session,
            metadata: { ...firstMetadata, hostPid: 12, hostStartMarker: 'start-two' }
        }
        expect(dispatch(reconnect, { ...second, seq: 3 })).toEqual({ ok: false })
        expect(dispatch(connect(), nextOwner)).toEqual({ ok: true })
        reconnect.trigger('messages-indeterminate', event(second))
        expect(store.messages.lookupQueuedMessage(session.id, steer.id).status).toBe('dispatching')
        now += 1
        reconnect.trigger('messages-provisional', { ...event(nextOwner), placedAt: 3 })
        now += 10
        reconnect.trigger('messages-consumed', { ...event(nextOwner), steered: true })
        expect(store.messages.getMessageById(session.id, steer.id)?.invokedAt).toBe(now - 10)
        expect(store.messages.getAgySteerAttempt(session.id, 'modern-steer')).toMatchObject({
            ...nextOwner, placedAt: null, expiresAt: null, pending: false
        })
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it.each([true, false])('keeps the output floor when the hub reopens (confirmed before reopen: %s)', early => {
    const originalDateNow = Date.now
    Date.now = () => 10_000
    const directory = mkdtempSync(join(tmpdir(), 'hapi-steer-floor-'))
    const path = join(directory, 'hub.db')
    let store = new Store(path)
    try {
        const metadata = { flavor: 'agy', machineId: 'machine', hostPid: 11, hostStartMarker: 'start' }
        const { id: sid } = store.sessions.getOrCreateSession('restart-floor', metadata, null, 'default')
        const steer = store.messages.addMessage(sid, { role: 'user', content: 'steer' }, 'restart-floor', undefined, 9_000)
        const attempt = { owner: JSON.stringify(['machine', 11, 'start']), seq: 1 }
        const payload = { sid, localIds: ['restart-floor'], attempt }
        const connect = () => {
            const session = store.sessions.getSession(sid)!
            const socket = new FakeSocket()
            registerSessionHandlers(socket as unknown as CliSocketWithData, {
                store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {}
            })
            return socket
        }
        const first = connect()
        first.trigger('message', { sid, message: reasoningContent('pre', 'pre', false) })
        const pre = store.messages.getAllMessages(sid).at(-1)!
        first.trigger('messages-steer-state', { ...payload, state: 'dispatching' })
        first.trigger('messages-provisional', { ...payload, placedAt: 1 })
        if (early) first.trigger('messages-consumed', { ...payload, steered: true })

        clearProvisionalPlacements(sid)
        store.close()
        store = new Store(path)
        const reopened = connect()
        reopened.trigger('message', { sid, message: reasoningContent('post', 'post', false) })
        const post = store.messages.getAllMessages(sid).at(-1)!
        if (!early) reopened.trigger('messages-consumed', { ...payload, steered: true })
        expect(post.createdAt).toBe(10_001)
        expect(store.messages.getMessagesByPosition(sid, 10).map(row => row.id)).toEqual([pre.id, steer.id, post.id])
    } finally {
        Date.now = originalDateNow
        store.close()
        Bun.gc(true)
        rmSync(directory, { recursive: true, force: true })
    }
})

it('publishes the same delivery cursor on both streams and only placement validity in the latest page', () => {
    const store = new Store(':memory:')
    const sse = new SSEManager(30_000, new VisibilityTracker())
    const engine = new SyncEngine(store, {} as Server, new RpcRegistry(), sse)
    try {
        const metadata = { path: '/tmp', host: 'local', flavor: 'agy', machineId: 'machine', hostPid: 11, hostStartMarker: 'start' }
        const session = store.sessions.getOrCreateSession('queue-proof', metadata, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: 'hold' }, 'queue-proof')
        const receive = (id: string, all: boolean) => {
            const placements: Array<{ event: SyncEvent; id?: string }> = []
            sse.subscribe({
                id, namespace: 'default', ...(all ? { all } : { sessionId: session.id }),
                send(event, id) { if (event.type === 'messages-provisional') placements.push({ event, id }) },
                sendHeartbeat() {}
            })
            return placements
        }
        const global = receive('global', true)
        const scoped = receive('scoped', false)
        const client = new FakeSocket()
        registerSessionHandlers(client as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => engine.handleRealtimeEvent(event)
        })
        const attempt = { owner: JSON.stringify(['machine', 11, 'start']), seq: 1 }
        const payload = { sid: session.id, localIds: ['queue-proof'], attempt }
        client.trigger('messages-steer-state', { ...payload, state: 'dispatching' })
        client.trigger('messages-provisional', { ...payload, placedAt: 1 })

        expect(scoped).toHaveLength(1)
        expect(global).toEqual(scoped)
        const latest = engine.getMessagesPage(session.id, { limit: 10 })
        expect(latest.page.queueWatermark).toBe(scoped[0]!.id)
        const placement = scoped[0]!.event
        if (placement.type !== 'messages-provisional') throw new Error('Missing placement event')
        expect(latest.messages[0]).toMatchObject({
            deliveryPending: true, deliveryPlacementActive: true, deliveryAttempt: placement.deliveryAttempts?.['queue-proof']
        })
        expect(latest.messages[0]?.placedAt).toBeUndefined()
    } finally {
        engine.stop()
        sse.stop()
        store.close()
    }
})

it('prunes expired provisional placements without a later acknowledgement', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const before = getProvisionalPlacementSessionCount()
        const session = store.sessions.getOrCreateSession('prune-expired', {}, null, 'default')
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'fix it' }
        }, 'steer-prune', undefined, 1_000)
        const socket = new FakeSocket()
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: () => {}, onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-prune'], placedAt: 1_000 })
        const afterAdd = getProvisionalPlacementSessionCount()
        expect(afterAdd).toBeGreaterThanOrEqual(before + 1)

        now = 10_000 + DEFAULT_SESSION_IDLE_TIMEOUT_MS + 1
        pruneExpiredProvisionalPlacements(now)
        expect(getProvisionalPlacementSessionCount()).toBeLessThan(afterAdd)
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('forgets a cached placement when the steer is requeued, uncertain, or the session ends', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('clear-placement', {}, null, 'default')
        const ids = ['steer-requeued', 'steer-uncertain', 'steer-ended']
        for (const localId of ids) {
            store.messages.addMessage(session.id, {
                role: 'user', content: { type: 'text', text: 'fix it' }
            }, localId, undefined, 9_000)
        }
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        for (const localId of ids) {
            socket.trigger('messages-provisional', { sid: session.id, localIds: [localId], placedAt: 9_000 })
        }
        socket.trigger('messages-steer-state', { sid: session.id, localIds: ['steer-requeued'], state: 'queued' })
        socket.trigger('messages-indeterminate', { sid: session.id, localIds: ['steer-uncertain'] })
        socket.trigger('session-end', { sid: session.id, time: now, reason: 'terminated' })

        now = 20_000
        for (const localId of ids) {
            socket.trigger('messages-consumed', { sid: session.id, localIds: [localId], placedAt: 99_000 })
        }
        const invokedAt = events
            .filter(event => event.type === 'messages-consumed')
            .map(event => (event as { invokedAt: number }).invokedAt)
        expect(invokedAt).toEqual([20_000, 20_000, 20_000])
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('uses a cached placement only for the local id it belongs to', () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    try {
        const session = store.sessions.getOrCreateSession('placement-owner', {}, null, 'default')
        for (const localId of ['steer-owned', 'other-prompt']) {
            store.messages.addMessage(session.id, {
                role: 'user', content: { type: 'text', text: 'fix it' }
            }, localId, undefined, 9_000)
        }
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: session }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })

        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-owned'], placedAt: 9_000 })
        now = 20_000
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-owned', 'other-prompt'], steered: true })

        const consumed = events.filter(event => event.type === 'messages-consumed') as Array<{
            localIds: string[]; invokedAt: number
        }>
        expect(consumed.find(event => event.localIds.includes('steer-owned'))?.invokedAt).toBe(10_000)
        expect(consumed.find(event => event.localIds.includes('other-prompt'))?.invokedAt).toBe(20_000)
        const rows = store.messages.getAllMessages(session.id)
        expect(rows.find(message => message.localId === 'steer-owned')?.invokedAt).toBe(10_000)
        expect(rows.find(message => message.localId === 'other-prompt')?.invokedAt).toBe(20_000)
    } finally {
        Date.now = originalDateNow
        store.close()
    }
})

it('does not reuse a placement after a worker crash, resume and retry', async () => {
    const originalDateNow = Date.now
    let now = 10_000
    Date.now = () => now
    const store = new Store(':memory:')
    const machine = 'placement-machine'
    const pid = 4242
    const startMarker = 'placement-marker'
    let ackCount = 0
    let placedSessionId = ''
    const io = {
        of: () => ({
            adapter: { rooms: { get: (room: string) => room === `session:${placedSessionId}` ? new Set(['cli-1']) : undefined } },
            to: () => ({
                emit: () => {},
                timeout: () => ({
                    emit: (_event: string, _data: unknown, ack: (err: Error | null, responses: Array<Record<string, boolean>>) => void) => {
                        ackCount += 1
                        ack(null, [ackCount === 1 ? { removed: true } : { accepted: true }])
                    }
                })
            })
        })
    } as unknown as Server
    const engine = new SyncEngine(store, io, new RpcRegistry(), { broadcast() {} } as never)
    try {
        engine.getOrCreateMachine(machine, { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' }, null, 'default')
        engine.handleMachineAlive({ machineId: machine, time: now })
        const session = engine.getOrCreateSession('crash-retry-placement', {
            path: '/tmp/project', host: 'localhost', machineId: machine, hostPid: pid,
            hostStartMarker: startMarker, startedBy: 'runner', lifecycleState: 'running',
            flavor: 'claude', claudeSessionId: 'claude-session-1'
        }, null, 'default', 'sonnet')
        placedSessionId = session.id
        engine.handleSessionAlive({ sid: session.id, time: now, thinking: true, mode: 'remote' })
        const retried = store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'steer it' }
        }, 'steer-retry', undefined, 9_000)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'other prompt' }
        }, 'other-prompt', undefined, 9_100)

        const stored = store.sessions.getSessionByNamespace(session.id, 'default')!
        const socket = new FakeSocket()
        const events: SyncEvent[] = []
        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store, resolveSessionAccess: () => ({ ok: true, value: stored as StoredSession }), emitAccessError() {},
            onWebappEvent: event => events.push(event), onAgentProgress: mock(() => {})
        })
        socket.trigger('messages-provisional', { sid: session.id, localIds: ['steer-retry'], placedAt: 9_500 })

        now = 11_000
        expect(engine.handleSessionChildExited({
            machineId: machine, namespace: 'default', sid: session.id,
            pid, processStartMarker: startMarker, time: now
        })).toBe(true)

        // The same session resumes; Retry requeues the abandoned local id.
        now = 12_000
        engine.handleSessionAlive({ sid: session.id, time: now, thinking: false, mode: 'remote' })
        store.messages.setMessagesDeliveryState(session.id, ['steer-retry'], 'indeterminate')
        expect(await engine.retryIndeterminateMessage(session.id, retried.id)).toMatchObject({ status: 'retried' })

        // An ordinary acknowledgement then settles both ids at the current time.
        now = 20_000
        socket.trigger('messages-consumed', { sid: session.id, localIds: ['steer-retry', 'other-prompt'] })
        const consumed = events.filter(event => event.type === 'messages-consumed') as Array<{ invokedAt: number }>
        expect(consumed.map(event => event.invokedAt)).toEqual([20_000])
        const rows = store.messages.getAllMessages(session.id)
        expect(rows.find(message => message.localId === 'steer-retry')?.invokedAt).toBe(20_000)
        expect(rows.find(message => message.localId === 'other-prompt')?.invokedAt).toBe(20_000)
    } finally {
        engine.stop()
        Date.now = originalDateNow
        store.close()
    }
})
