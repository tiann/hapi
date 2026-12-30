import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { RpcGateway } from './rpcGateway'

const io = { of: () => ({ adapter: { rooms: new Map() }, to: () => ({ emit: () => {} }) }) }
let engine: SyncEngine
let store: Store
let steer: ReturnType<typeof spyOn<RpcGateway, 'steerQueuedMessage'>>

async function createSession(options: { thinking?: boolean; followUpDefault?: 'queue' | 'steer'; flavor?: string; requests?: Record<string, unknown>; automaticSteer?: boolean } = {}) {
    store = new Store(':memory:')
    engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
    const dataDir = await mkdtemp(join(tmpdir(), 'hapi-follow-up-'))
    if (options.followUpDefault) {
        await writeFile(join(dataDir, 'settings.json'), JSON.stringify({ followUpDefault: options.followUpDefault }))
    }
    engine.setSettingsDataDirForTests(dataDir)
    steer = spyOn(RpcGateway.prototype, 'steerQueuedMessage').mockResolvedValue({ steered: true })
    const session = engine.getOrCreateSession(
        'follow-up',
        { path: '/tmp/project', host: 'localhost', flavor: options.flavor ?? 'claude', capabilities: { automaticSteer: options.automaticSteer ?? true } },
        { requests: options.requests ?? {}, completedRequests: {}, steeringActive: true },
        'default'
    )
    engine.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: options.thinking ?? true })
    return session.id
}

/** Lets the detached steer attempt settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

afterEach(() => {
    steer.mockRestore()
    engine.stop()
})

describe('follow-up delivery', () => {
    it('queues a default send and steers it into the running turn', async () => {
        const sessionId = await createSession()
        await engine.sendMessage(sessionId, { text: 'also check the tests', localId: 'm1', deliveryMode: 'default' })
        await settle()

        expect(steer).toHaveBeenCalledWith(sessionId, 'm1', { automatic: true })
        expect(store.messages.getUninvokedLocalMessages(sessionId).map((m) => m.localId)).toEqual(['m1'])
    })

    it('leaves the message queued when the steer is refused', async () => {
        const sessionId = await createSession()
        steer.mockResolvedValue({ steered: false, error: 'No active turn' })
        await engine.sendMessage(sessionId, { text: 'later', localId: 'm1', deliveryMode: 'default' })
        await settle()

        expect(store.messages.lookupQueuedMessage(sessionId, 'm1').status).toBe('queued')
    })

    it('tries once more when the runner had not admitted the message yet', async () => {
        const sessionId = await createSession()
        steer.mockResolvedValueOnce({ steered: false, error: 'Message not queued' })
        await engine.sendMessage(sessionId, { text: 'hi', localId: 'm1', deliveryMode: 'default' })
        await new Promise((resolve) => setTimeout(resolve, 1_100))

        // An earlier test's retry can land here too; count only this session.
        expect(steer.mock.calls.filter(([id]) => id === sessionId)).toHaveLength(2)
    })

    it.each([
        ['the hub default is Queue', { followUpDefault: 'queue' as const }, { text: 'hi', deliveryMode: 'default' as const }],
        ['the send asks for Queue', {}, { text: 'hi', deliveryMode: 'queue' as const }],
        ['the mode is omitted (older clients, peers)', {}, { text: 'hi' }],
        ['no turn is running', { thinking: false }, { text: 'hi', deliveryMode: 'default' as const }],
        ['the agent cannot steer', { flavor: 'gemini' }, { text: 'hi', deliveryMode: 'default' as const }],
        ['the Claude runner predates the automatic-steer guard', { automaticSteer: false }, { text: 'hi', deliveryMode: 'default' as const }],
        ['an approval or question is waiting', { requests: { r1: { tool: 'Bash', arguments: {}, createdAt: 1 } } }, { text: 'hi', deliveryMode: 'default' as const }],
        ['the text is a slash command', {}, { text: '/compact', deliveryMode: 'default' as const }],
        ['the message has attachments', {}, {
            text: 'hi', deliveryMode: 'default' as const,
            attachments: [{ id: 'a', filename: 'a.txt', mimeType: 'text/plain', size: 1, path: '/tmp/a.txt' }]
        }],
    ])('only queues when %s', async (_name, sessionOptions, payload) => {
        const sessionId = await createSession(sessionOptions)
        await engine.sendMessage(sessionId, { localId: 'm1', ...payload })
        await settle()

        expect(steer).not.toHaveBeenCalled()
        expect(store.messages.lookupQueuedMessage(sessionId, 'm1').status).toBe('queued')
    })

    it('steers an explicit Steer even when the hub default is Queue', async () => {
        const sessionId = await createSession({ followUpDefault: 'queue' })
        await engine.sendMessage(sessionId, { text: 'now', localId: 'm1', deliveryMode: 'steer' })
        await settle()

        expect(steer).toHaveBeenCalledWith(sessionId, 'm1', { automatic: true })
    })

    it('does not steer again when a lost-response send is replayed', async () => {
        const sessionId = await createSession()
        steer.mockImplementation(async (id, localId) => {
            // The runner dispatched the row but its acknowledgement was lost.
            store.messages.setMessagesDeliveryState(id, [localId], 'indeterminate')
            return { steered: false, error: 'Steer state is indeterminate' }
        })
        await engine.sendMessage(sessionId, { text: 'once', localId: 'm1', deliveryMode: 'default' })
        await settle()
        steer.mockClear()

        await engine.sendMessage(sessionId, { text: 'once', localId: 'm1', deliveryMode: 'default' })
        // The replay queues behind the first send's one-second retry.
        await new Promise((resolve) => setTimeout(resolve, 1_100))

        expect(steer.mock.calls.filter(([id]) => id === sessionId)).toHaveLength(0)
    })

    it('is not held back by an unacknowledged OpenCode event row', async () => {
        const sessionId = await createSession({ flavor: 'opencode' })
        store.messages.addMessage(sessionId,
            { role: 'agent', content: { id: 'e1', type: 'event', data: { type: 'message', message: 'Compaction started' } } },
            'opencode:ses_x:compaction:msg_1:started')
        await engine.sendMessage(sessionId, { text: 'next', localId: 'm1', deliveryMode: 'default' })
        await settle()

        expect(steer).toHaveBeenCalledWith(sessionId, 'm1', { automatic: true })
    })

    it('keeps a later message behind one that is still queued', async () => {
        const sessionId = await createSession()
        await engine.sendMessage(sessionId, { text: 'first', localId: 'm1', deliveryMode: 'queue' })
        await engine.sendMessage(sessionId, { text: 'second', localId: 'm2', deliveryMode: 'default' })
        await settle()

        expect(steer).not.toHaveBeenCalled()
    })
})
