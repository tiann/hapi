import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol/rpcMethods'
import type { MessageQueue2 } from '@/utils/MessageQueue2'
import type { AgyMode } from './types'

const mocks = vi.hoisted(() => ({
    loop: vi.fn(),
    bootstrap: vi.fn(),
    existing: vi.fn(),
    listModels: vi.fn(),
    registerHandler: vi.fn(),
    onUserMessage: vi.fn(),
    receiveUserMessage: vi.fn(),
    cleanup: vi.fn(),
    markCrash: vi.fn(),
}))

vi.mock('./loop', () => ({ agyLoop: mocks.loop }))
vi.mock('@/agent/sessionFactory', () => ({ bootstrapSession: mocks.bootstrap, bootstrapExistingSession: mocks.existing }))
vi.mock('@/modules/common/agyModels', () => ({ listAgyModels: mocks.listModels }))
vi.mock('@/agent/runnerLifecycle', () => ({
    createRunnerLifecycle: () => ({
        registerProcessHandlers: vi.fn(), cleanupAndExit: mocks.cleanup, markCrash: mocks.markCrash, setSessionEndReason: vi.fn(),
    }),
    createModeChangeHandler: () => vi.fn(),
}))
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: vi.fn() }))
vi.mock('@/agent/localHandoff', () => ({ registerLocalHandoffHandler: vi.fn() }))
vi.mock('@/claude/utils/startHappyServer', () => ({
    startDisplayLinksLoopback: vi.fn(async () => ({
        url: 'http://127.0.0.1:9/',
        stop: vi.fn(),
    })),
}))

import { runAgy } from './runAgy'

const catalog = [
    { modelId: 'gemini-4-argon-medium' },
    { modelId: 'gemini-4-argon-high' },
    { modelId: 'gemini-4-argon-max' },
    { modelId: 'gpt-oss-120b-medium' },
]

function getConfigHandler() {
    return mocks.registerHandler.mock.calls.find(([method]) => method === RPC_METHODS.SetSessionConfig)![1] as
        (config: { model?: string | null; effort?: string | null; permissionMode?: string }) => Promise<unknown>
}

describe('runAgy model and effort config', () => {
    afterEach(() => {
        expect(mocks.markCrash).not.toHaveBeenCalled()
    })
    beforeEach(() => {
        vi.resetAllMocks()
        type Delivery = { message: { content: { text: string } }; localId?: string }
        const pending: Delivery[] = []
        let onMessage: ((message: Delivery['message'], localId?: string) => void) | undefined
        // Match ApiSessionClient's existing pre-handler buffering contract.
        mocks.onUserMessage.mockImplementation((handler) => {
            onMessage = handler
            for (const delivery of pending.splice(0)) handler(delivery.message, delivery.localId)
        })
        mocks.receiveUserMessage.mockImplementation((text: string, localId?: string) => {
            const message = { content: { text } }
            if (onMessage) onMessage(message, localId)
            else pending.push({ message, localId })
        })
        const bootstrap = {
            api: {},
            session: {
                onUserMessage: mocks.onUserMessage,
                onCancelQueuedMessage: vi.fn(),
                onRetryQueuedMessage: vi.fn(),
                rpcHandlerManager: { registerHandler: mocks.registerHandler },
            },
        }
        mocks.bootstrap.mockResolvedValue(bootstrap)
        mocks.existing.mockResolvedValue(bootstrap)
        mocks.listModels.mockResolvedValue({ success: true, availableModels: catalog })
    })

    it.each([false, true])('normalizes launch/resume selection (existing=%s)', async (existing) => {
        await runAgy({
            model: 'gemini-4-argon-medium', effort: 'high', workingDirectory: '/tmp',
            ...(existing ? { existingSessionId: 'hub-session', resumeSessionId: 'brain-session' } : {}),
        })
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-4-argon', effort: 'high' }))
        if (!existing) {
            expect(mocks.bootstrap).toHaveBeenCalledWith(expect.objectContaining({ model: 'gemini-4-argon-medium', effort: 'high' }))
        }
    })

    it.each([false, true])('bootstraps before a slow catalog, buffers early input, and orders RPC after initialization (existing=%s)', async (existing) => {
        let resolveCatalog!: (response: { success: true; availableModels: typeof catalog }) => void
        mocks.listModels.mockReturnValueOnce(new Promise((resolve) => { resolveCatalog = resolve }))
        let rpcApplied = false
        let rpc: Promise<unknown>
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'high' })
            await rpc
            mocks.receiveUserMessage('after config', 'second')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'max' })
        })

        const running = runAgy({
            model: 'gemini-4-argon-medium', effort: 'high', workingDirectory: '/tmp',
            ...(existing ? { existingSessionId: 'hub-session', resumeSessionId: 'brain-session' } : {}),
        })
        await vi.waitFor(() => expect(mocks.listModels).toHaveBeenCalledOnce())
        expect(existing ? mocks.existing : mocks.bootstrap).toHaveBeenCalledOnce()
        expect(mocks.loop).not.toHaveBeenCalled()
        expect(mocks.onUserMessage).not.toHaveBeenCalled()
        mocks.receiveUserMessage('early prompt', 'first')
        rpc = getConfigHandler()({ effort: 'max' }).then((result) => {
            rpcApplied = true
            return result
        })
        await Promise.resolve()
        expect(rpcApplied).toBe(false)
        expect(mocks.listModels).toHaveBeenCalledOnce()

        resolveCatalog({ success: true, availableModels: catalog })
        await running
        await expect(rpc).resolves.toEqual({ applied: { model: 'gemini-4-argon', effort: 'max' } })
        expect(mocks.cleanup).toHaveBeenCalledOnce()
    })

    it.each([undefined, 'auto', 'default'])('does not probe the catalog for default model %s', async (model) => {
        await runAgy({ model, effort: 'high', workingDirectory: '/tmp' })
        expect(mocks.listModels).not.toHaveBeenCalled()
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({ model: undefined, effort: 'high' }))
    })

    it.each([
        [undefined, 'gemini-4-argon-medium', null],
        ['high', 'gemini-4-argon', 'high'],
    ])('adopts the model agy reports when none was requested (effort=%s)', async (effort, model, expectedEffort) => {
        const instance = { setPermissionMode: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), pushKeepAlive: vi.fn() } as
            Record<string, ReturnType<typeof vi.fn>> & { adoptReportedModel?: (modelId: string) => void }
        mocks.loop.mockImplementation(async ({ messageQueue, onSessionReady }: {
            messageQueue: MessageQueue2<AgyMode>
            onSessionReady: (session: typeof instance) => void
        }) => {
            onSessionReady(instance)
            instance.adoptReportedModel!('gemini-4-argon-medium')
            expect(instance.setModel).toHaveBeenLastCalledWith(model)
            expect(instance.pushKeepAlive).toHaveBeenCalledTimes(2)
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'go' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model, effort: expectedEffort })
            instance.adoptReportedModel!('gemini-4-argon-max')
            expect(instance.setModel).toHaveBeenLastCalledWith(model)
        })
        await runAgy({ effort: effort as 'high' | undefined, workingDirectory: '/tmp' })
    })

    it('queues the first message with the permission mode the session was spawned with', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'plan this' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ permissionMode: 'plan' })
        })
        await runAgy({ permissionMode: 'plan', workingDirectory: '/tmp' })
        expect(mocks.loop).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: 'plan' }))
    })

    it('routes a selected permission mode through the session hook and keeps the selection queued', async () => {
        const instance = {
            setPermissionMode: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), pushKeepAlive: vi.fn(),
            applyPermissionMode: vi.fn(async () => {}),
        }
        mocks.loop.mockImplementation(async ({ messageQueue, onSessionReady }: {
            messageQueue: MessageQueue2<AgyMode>
            onSessionReady: (session: typeof instance) => void
        }) => {
            onSessionReady(instance)
            await expect(getConfigHandler()({ permissionMode: 'acceptEdits' })).resolves.toEqual({
                applied: { permissionMode: 'acceptEdits' },
            })
            expect(instance.applyPermissionMode).toHaveBeenCalledWith('acceptEdits')
            expect(instance.setPermissionMode).toHaveBeenCalledWith('acceptEdits')
            expect(instance.pushKeepAlive).toHaveBeenCalled()
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'go' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ permissionMode: 'acceptEdits' })
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('fails the request and returns to the previous mode when agy refuses the switch', async () => {
        const instance = {
            setPermissionMode: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), pushKeepAlive: vi.fn(),
            applyPermissionMode: vi.fn(async (mode: string) => { if (mode === 'plan') throw new Error('agy refused') }),
        }
        mocks.loop.mockImplementation(async ({ messageQueue, onSessionReady }: {
            messageQueue: MessageQueue2<AgyMode>
            onSessionReady: (session: typeof instance) => void
        }) => {
            onSessionReady(instance)
            await getConfigHandler()({ permissionMode: 'acceptEdits' })

            // Two refused requests at once: neither may become the mode the other returns to.
            const refused = await Promise.allSettled([
                getConfigHandler()({ permissionMode: 'plan' }),
                getConfigHandler()({ permissionMode: 'plan' }),
            ])

            expect(refused.map((result) => result.status)).toEqual(['rejected', 'rejected'])
            expect(instance.applyPermissionMode.mock.calls.map(([mode]) => mode))
                .toEqual(['acceptEdits', 'plan', 'acceptEdits', 'plan', 'acceptEdits'])
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'go' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ permissionMode: 'acceptEdits' })
        })
        await runAgy({ workingDirectory: '/tmp' })
    })

    it('downgrades Auto to Request Review when a fresh ACP session stops advertising it', async () => {
        const instance = {
            setPermissionMode: vi.fn(), setModel: vi.fn(), setEffort: vi.fn(), pushKeepAlive: vi.fn(),
            sendSessionEvent: vi.fn(),
            applyPermissionMode: vi.fn(async () => {}),
        }
        let reportedModes: ((modes: readonly string[]) => void) | undefined
        mocks.loop.mockImplementation(async ({ messageQueue, onSessionReady }: {
            messageQueue: MessageQueue2<AgyMode>
            onSessionReady: (session: typeof instance) => void
        }) => {
            onSessionReady(instance)
            reportedModes = (instance as { onAgyModesReported?: (modes: readonly string[]) => void }).onAgyModesReported
            // Advertised Auto stays selected.
            reportedModes!(['default', 'auto'])
            expect(instance.applyPermissionMode).not.toHaveBeenCalled()
            expect(instance.sendSessionEvent).not.toHaveBeenCalled()

            reportedModes!(['default', 'plan'])
            await vi.waitFor(() => expect(instance.setPermissionMode).toHaveBeenCalledWith('request-review'))
            expect(instance.applyPermissionMode).toHaveBeenCalledWith('request-review')
            expect(instance.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: 'Antigravity no longer offers Auto mode; this session now uses Request Review.'
            })
            expect(instance.sendSessionEvent).toHaveBeenCalledTimes(1)

            // New prompts snapshot the fallback mode, not the lost Auto.
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'go' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ permissionMode: 'request-review' })

            // Announced once: a replacement session reporting the same modes is silent.
            const announcements = instance.sendSessionEvent.mock.calls.length
            const switches = instance.applyPermissionMode.mock.calls.length
            reportedModes!(['default', 'plan'])
            expect(instance.sendSessionEvent).toHaveBeenCalledTimes(announcements)
            expect(instance.applyPermissionMode).toHaveBeenCalledTimes(switches)
        })
        await runAgy({ permissionMode: 'auto', workingDirectory: '/tmp' })
    })

    it('cleans up a bootstrapped session if catalog initialization rejects', async () => {
        mocks.listModels.mockRejectedValueOnce(new Error('catalog unavailable'))
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
        expect(mocks.bootstrap).toHaveBeenCalledOnce()
        expect(mocks.loop).not.toHaveBeenCalled()
        expect(mocks.cleanup).toHaveBeenCalledOnce()
        expect(mocks.markCrash).toHaveBeenCalledWith(expect.objectContaining({ message: 'catalog unavailable' }))
        mocks.markCrash.mockClear()
    })

    it('applies RPC effort, acknowledges normalization, and preserves earlier queue snapshots', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            const handler = getConfigHandler()
            send({ content: { text: 'before' } }, 'first')
            await expect(handler({ effort: 'max' })).resolves.toEqual({
                applied: { model: 'gemini-4-argon', effort: 'max' },
            })
            send({ content: { text: 'after' } }, 'second')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'medium' })
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'max' })

            await expect(handler({ model: 'gemini-4-argon-high' })).resolves.toEqual({
                applied: { model: 'gemini-4-argon', effort: 'high' },
            })
            await expect(handler({ model: 'gemini-4-argon-high', effort: null })).resolves.toEqual({
                applied: { model: 'gemini-4-argon', effort: null },
            })
            await expect(handler({ model: 'gpt-oss-120b-medium' })).resolves.toEqual({
                applied: { model: 'gpt-oss-120b-medium', effort: null },
            })
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
        expect(mocks.cleanup).toHaveBeenCalledOnce()
    })

    it('rejects an invalid RPC effort before changing runtime state', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            await expect(getConfigHandler()({ model: 'gpt-oss-120b-medium', effort: 'extreme' }))
                .rejects.toThrow('Invalid Antigravity effort')
            mocks.onUserMessage.mock.calls[0]![0]({ content: { text: 'still original' } }, 'first')
            expect((await messageQueue.waitForMessagesAndGetAsString())?.mode)
                .toMatchObject({ model: 'gemini-4-argon', effort: 'medium' })
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('enqueues /swarm board as an isolated control message while leaving /swarm tasks mergeable', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'first prompt' } }, 'm1')
            send({ content: { text: '/swarm board --channel parser' } }, 'm2')
            send({ content: { text: '/swarm refactor parser' } }, 'm3')

            const firstBatch = await messageQueue.waitForMessagesAndGetAsString()
            expect(firstBatch?.message).toBe('first prompt')

            const boardBatch = await messageQueue.waitForMessagesAndGetAsString()
            expect(boardBatch?.message).toBe('/swarm board --channel parser')
            expect(boardBatch?.isolate).toBe(true)

            const swarmTaskBatch = await messageQueue.waitForMessagesAndGetAsString()
            expect(swarmTaskBatch?.message).toBe('/swarm refactor parser')
            expect(swarmTaskBatch?.isolate).toBe(false)
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('delivers a bare /compact as its own isolated prompt between queued messages', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: 'first prompt' } }, 'm1')
            send({ content: { text: '/compact' } }, 'm2')
            send({ content: { text: 'later prompt' } }, 'm3')
            send({ content: { text: '  /compact  ' } }, 'm4')

            const first = await messageQueue.waitForMessagesAndGetAsString()
            expect(first?.message).toBe('first prompt')
            expect(first?.isolate).toBe(false)

            const compact = await messageQueue.waitForMessagesAndGetAsString()
            expect(compact?.message).toBe('/compact')
            expect(compact?.isolate).toBe(true)

            const later = await messageQueue.waitForMessagesAndGetAsString()
            expect(later?.message).toBe('later prompt')
            expect(later?.isolate).toBe(false)

            const trimmed = await messageQueue.waitForMessagesAndGetAsString()
            expect(trimmed?.message).toBe('  /compact  ')
            expect(trimmed?.isolate).toBe(true)
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('keeps /compact with arguments, prose, or attachments an ordinary message', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({ content: { text: '/compact the notes' } }, 'm1')
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({
                message: '/compact the notes',
                isolate: false,
            })

            send({ content: { text: 'explain /compact' } }, 'm2')
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({
                message: 'explain /compact',
                isolate: false,
            })

            send({
                content: {
                    text: '/compact',
                    attachments: [
                        { id: '1', filename: 'notes.txt', mimeType: 'text/plain', size: 8, path: '/uploads/notes.txt' }
                    ]
                }
            }, 'm3')
            expect(await messageQueue.waitForMessagesAndGetAsString()).toMatchObject({
                message: '@/uploads/notes.txt\n\n/compact',
                isolate: false,
            })
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })

    it('keeps @path refs in queued message text for stream-json/restore while carrying inline imageAttachments in mode', async () => {
        mocks.loop.mockImplementation(async ({ messageQueue }: { messageQueue: MessageQueue2<AgyMode> }) => {
            const send = mocks.onUserMessage.mock.calls[0]![0]
            send({
                content: {
                    text: 'check screenshot',
                    attachments: [
                        { id: '1', filename: 'shot.png', mimeType: 'image/png', size: 12, path: '/uploads/shot.png' },
                        { id: '2', filename: 'notes.txt', mimeType: 'text/plain', size: 8, path: '/uploads/notes.txt' }
                    ]
                }
            }, 'm-captioned')
            send({
                content: {
                    text: '',
                    attachments: [
                        { id: '3', filename: 'only.webp', mimeType: 'image/webp', size: 20, path: '/uploads/only.webp' }
                    ]
                }
            }, 'm-image-only')

            const first = await messageQueue.waitForMessagesAndGetAsString()
            expect(first?.message).toBe('@/uploads/shot.png @/uploads/notes.txt\n\ncheck screenshot')
            expect(first?.mode.imageAttachments).toEqual([
                { path: '/uploads/shot.png', mimeType: 'image/png', filename: 'shot.png' }
            ])

            const second = await messageQueue.waitForMessagesAndGetAsString()
            expect(second?.message).toBe('@/uploads/only.webp')
            expect(second?.mode.imageAttachments).toEqual([
                { path: '/uploads/only.webp', mimeType: 'image/webp', filename: 'only.webp' }
            ])
        })
        await runAgy({ model: 'gemini-4-argon-medium', workingDirectory: '/tmp' })
    })
})
