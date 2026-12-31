import { expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol'
import { IncomingMessageFilter } from '@/api/apiSession'
import type { UserMessage } from '@/api/types'
import { bootstrapSession } from '@/agent/sessionFactory'
import { runHermes } from './runHermes'
import type { HermesSession } from './session'

vi.mock('@/agent/sessionFactory', () => ({ bootstrapSession: vi.fn() }))
vi.mock('@/agent/runnerLifecycle', () => ({
    setControlledByUser: vi.fn(),
    createRunnerLifecycle: ({ stopKeepAlive }: { stopKeepAlive: () => void }) => ({
        registerProcessHandlers: vi.fn(),
        setSessionEndReason: vi.fn(),
        markCrash(error: unknown) { throw error },
        cleanupAndExit: stopKeepAlive
    })
}))
const launch = vi.fn<(session: HermesSession, options: {
    onModelRollback: (model: string | null, revision?: number) => void
}) => Promise<void>>()
vi.mock('./hermesRemoteLauncher', () => ({
    HermesRemoteLauncher: class {
        constructor(private readonly session: HermesSession, private readonly options: Parameters<typeof launch>[1]) {}
        async launch() {
            await launch(this.session, this.options)
        }
    }
}))

it('keeps commands and uploads separate between ordinary Hermes turns', async () => {
    const turns: string[] = []
    launch.mockImplementationOnce(async session => {
        while (session.queue.size()) {
            const batch = await session.queue.waitForMessagesAndGetAsString()
            if (batch) turns.push(batch.message)
        }
    })
    const consumed = vi.fn()
    const client = {
        keepAlive: vi.fn(),
        emitMessagesConsumed: consumed,
        rpcHandlerManager: { registerHandler: vi.fn() },
        onCancelQueuedMessage: vi.fn(),
        onUserMessage(enqueue: (message: UserMessage, localId: string) => void) {
            const file = { id: 'file', path: 'file.pdf', filename: 'file.pdf', mimeType: 'application/pdf', size: 1 }
            for (const text of ['first', 'second', '/version', 'pdf', 'next']) {
                const attachments = text === 'pdf' ? [file] : undefined
                enqueue({ role: 'user', content: { type: 'text', text, attachments } }, text)
            }
        }
    }
    vi.mocked(bootstrapSession).mockResolvedValue({ session: client, sessionInfo: {} } as never)
    await runHermes()
    expect(turns).toEqual(['first\nsecond', '/version', 'pdf', 'next'])
    expect(consumed.mock.calls).toEqual([[['first', 'second']], [['/version']], [['pdf']], [['next']]])
})

it('keeps one copy of each queued or in-flight prompt across heartbeat replays', async () => {
    let enqueue!: (message: UserMessage, localId: string) => void
    const client = {
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() },
        onCancelQueuedMessage: vi.fn(),
        onUserMessage(handler: typeof enqueue) { enqueue = handler }
    }
    vi.mocked(bootstrapSession).mockResolvedValue({ session: client, sessionInfo: {} } as never)
    launch.mockImplementationOnce(async session => {
        const filter = new IncomingMessageFilter()
        const ids = Array.from({ length: 257 }, (_, index) => `turn-${index}`)
        const replay = () => {
            for (const id of ids) {
                if (filter.accept({ id })) enqueue({ role: 'user', content: { type: 'text', text: id } }, id)
            }
        }
        replay()
        replay()
        const batch = (await session.queue.waitForDeferredBatch())!
        expect(batch.items).toHaveLength(ids.length)
        expect(batch.message).toBe(ids.join('\n'))
        replay()
        expect(session.queue.cancelByLocalId(ids[0])).toBe('in-flight')
        session.queue.commitBatch(batch)
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(ids)
        expect(session.queue.size()).toBe(0)
    })
    await runHermes()
})

it('ignores a stale model rollback while still rolling back the current selection', async () => {
    let enqueue!: (message: UserMessage, localId: string) => void
    let setConfig!: (config: { model: string }) => Promise<unknown>
    const client = {
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        rpcHandlerManager: {
            registerHandler(method: string, handler: typeof setConfig) {
                if (method === RPC_METHODS.SetSessionConfig) setConfig = handler
            }
        },
        onCancelQueuedMessage: vi.fn(),
        onUserMessage(handler: typeof enqueue) { enqueue = handler }
    }
    vi.mocked(bootstrapSession).mockResolvedValue({ session: client, sessionInfo: {} } as never)
    launch.mockImplementationOnce(async (session, options) => {
        const next = async (text: string) => {
            enqueue({ role: 'user', content: { type: 'text', text } }, text)
            return (await session.queue.waitForMessagesAndGetAsString())!.mode
        }
        await setConfig({ model: 'first' })
        const first = await next('one')
        await setConfig({ model: 'second' })
        options.onModelRollback('fallback', first.modelRevision)
        expect(session.getModel()).toBe('second')
        const second = await next('two')
        expect(second.model).toBe('second')
        options.onModelRollback('fallback', second.modelRevision)
        expect(session.getModel()).toBe('fallback')
    })
    await runHermes()
})
