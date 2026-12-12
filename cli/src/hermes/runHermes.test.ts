import { expect, it, vi } from 'vitest'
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
const turns: string[] = []
vi.mock('./hermesRemoteLauncher', () => ({
    HermesRemoteLauncher: class {
        constructor(private readonly session: HermesSession) {}
        async launch() {
            while (this.session.queue.size()) {
                const batch = await this.session.queue.waitForMessagesAndGetAsString()
                if (batch) turns.push(batch.message)
            }
        }
    }
}))

it('keeps slash commands and their local IDs separate between ordinary Hermes turns', async () => {
    const consumed = vi.fn()
    const client = {
        keepAlive: vi.fn(),
        emitMessagesConsumed: consumed,
        rpcHandlerManager: { registerHandler: vi.fn() },
        onCancelQueuedMessage: vi.fn(),
        onUserMessage(enqueue: (message: UserMessage, localId: string) => void) {
            for (const text of ['first', 'second', '/version', 'next']) {
                enqueue({ role: 'user', content: { type: 'text', text } }, text)
            }
        }
    }
    vi.mocked(bootstrapSession).mockResolvedValue({ session: client, sessionInfo: {} } as never)
    await runHermes()
    expect(turns).toEqual(['first\nsecond', '/version', 'next'])
    expect(consumed.mock.calls).toEqual([[['first', 'second']], [['/version']], [['next']]])
})
