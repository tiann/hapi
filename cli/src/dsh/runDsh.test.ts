import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RPC_METHODS } from '@hapi/protocol'

const harness = vi.hoisted(() => {
    const session = {
        rpcHandlerManager: { registerHandler: vi.fn() },
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        updateMetadata: vi.fn(),
        getMetadata: vi.fn(() => ({})),
        onUserMessage: vi.fn(),
        onCancelQueuedMessage: vi.fn(),
        sendSessionDeath: vi.fn(),
        flush: vi.fn(async () => true),
        close: vi.fn(async () => {})
    }
    const lifecycleOptions: { stopKeepAlive?: () => void; onBeforeClose?: () => void | Promise<void> } = {}
    const lifecycle = {
        registerProcessHandlers: vi.fn(),
        cleanupAndExit: vi.fn(async () => {
            lifecycleOptions.stopKeepAlive?.()
        }),
        markCrash: vi.fn(),
        setSessionEndReason: vi.fn(),
        setArchiveReason: vi.fn()
    }

    return {
        session,
        lifecycle,
        lifecycleOptions,
        bootstrapExistingSession: vi.fn(),
        bootstrapSession: vi.fn(),
        setControlledByUser: vi.fn(),
        createRunnerLifecycle: vi.fn((options: typeof lifecycleOptions): ReturnType<typeof import('@/agent/runnerLifecycle').createRunnerLifecycle> => {
            lifecycleOptions.stopKeepAlive = options.stopKeepAlive
            lifecycleOptions.onBeforeClose = options.onBeforeClose
            return lifecycle as unknown as ReturnType<typeof import('@/agent/runnerLifecycle').createRunnerLifecycle>
        }),
        registerKillSessionHandler: vi.fn(),
        registerSessionConfigRpc: vi.fn(),
        launcherLaunch: vi.fn(async () => {}),
        launcherClose: vi.fn(async () => {}),
        launcherConstructor: vi.fn()
    }
})

vi.mock('@/agent/sessionFactory', () => ({
    bootstrapExistingSession: harness.bootstrapExistingSession,
    bootstrapSession: harness.bootstrapSession
}))
vi.mock('@/agent/runnerLifecycle', () => ({
    createRunnerLifecycle: harness.createRunnerLifecycle,
    setControlledByUser: harness.setControlledByUser
}))
vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: harness.registerKillSessionHandler
}))
vi.mock('@/agent/sessionConfigRpc', () => ({
    registerSessionConfigRpc: harness.registerSessionConfigRpc
}))
vi.mock('@/ui/logger', () => ({
    logger: {
        getLogPath: vi.fn(() => '/tmp/dsh-test/hapi.log'),
        debug: vi.fn()
    }
}))
vi.mock('./dshRemoteLauncher', () => ({
    DshRemoteLauncher: class {
        constructor(...args: unknown[]) {
            harness.launcherConstructor(...args)
        }

        async launch(): Promise<void> {
            await harness.launcherLaunch()
        }

        async kill(): Promise<void> {}

        async close(): Promise<void> {
            await harness.launcherClose()
        }
    }
}))

import { runDsh } from './runDsh'

describe('runDsh', () => {
    beforeEach(() => {
        harness.session.rpcHandlerManager.registerHandler.mockClear()
        harness.lifecycleOptions.stopKeepAlive = undefined
        harness.lifecycleOptions.onBeforeClose = undefined
        harness.bootstrapExistingSession.mockReset()
        harness.bootstrapSession.mockReset()
        harness.setControlledByUser.mockClear()
        harness.createRunnerLifecycle.mockClear()
        harness.registerKillSessionHandler.mockClear()
        harness.registerSessionConfigRpc.mockClear()
        harness.launcherLaunch.mockReset().mockResolvedValue(undefined)
        harness.launcherClose.mockReset().mockResolvedValue(undefined)
        harness.launcherConstructor.mockClear()
        harness.session.updateMetadata.mockClear()
        harness.session.getMetadata.mockReturnValue({})
        harness.session.sendSessionDeath.mockClear()
        harness.session.flush.mockClear()
        harness.session.close.mockClear()
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-dsh',
                metadata: { dshSessionId: 'dsh-session-1' }
            },
            machineId: 'm1'
        })
        harness.bootstrapSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-fresh', metadata: {} },
            machineId: 'm1'
        })
    })

    async function useRealLifecycle() {
        const { createRunnerLifecycle } = await vi.importActual<typeof import('@/agent/runnerLifecycle')>('@/agent/runnerLifecycle')
        let lifecycle!: ReturnType<typeof createRunnerLifecycle>
        harness.createRunnerLifecycle.mockImplementationOnce(options => {
            lifecycle = createRunnerLifecycle({ ...options, session: harness.session as never, logTag: 'dsh' })
            return lifecycle
        })
        return () => lifecycle
    }

    it('does not construct or launch DSH when hub archive was latched during bootstrap', async () => {
        await useRealLifecycle()
        const { registerKillSessionHandler } = await vi.importActual<typeof import('@/claude/registerKillSessionHandler')>('@/claude/registerKillSessionHandler')
        harness.registerKillSessionHandler.mockImplementationOnce(registerKillSessionHandler)
        Object.assign(harness.session, { hubArchived: true })
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        try {
            await runDsh({ workingDirectory: '/tmp/project' })
            expect(harness.launcherConstructor).not.toHaveBeenCalled()
            expect(harness.launcherLaunch).not.toHaveBeenCalled()
            expect(harness.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith('terminated')
        } finally {
            Object.assign(harness.session, { hubArchived: false })
            exit.mockRestore()
        }
    })

    it('emits terminated when lifecycle archive ends the launcher', async () => {
        const getLifecycle = await useRealLifecycle()
        let finishLaunch!: () => void
        harness.launcherLaunch.mockImplementationOnce(() => new Promise<void>(resolve => { finishLaunch = resolve }))
        harness.launcherClose.mockImplementationOnce(async () => { finishLaunch() })
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        try {
            const running = runDsh({ workingDirectory: '/tmp/project' })
            await vi.waitFor(() => expect(harness.launcherLaunch).toHaveBeenCalled())
            getLifecycle().setArchiveReason('User terminated')
            await getLifecycle().cleanup()
            await running
            expect(harness.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith('terminated')
            expect(harness.session.close).toHaveBeenCalledTimes(1)
        } finally { exit.mockRestore() }
    })

    it('finalizes a rejected launch with an error', async () => {
        await useRealLifecycle()
        harness.launcherLaunch.mockRejectedValueOnce(new Error('initialization failed'))
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        try {
            await runDsh({ workingDirectory: '/tmp/project' })
            expect(harness.launcherClose).toHaveBeenCalledTimes(1)
            expect(harness.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith('error')
            expect(harness.session.close).toHaveBeenCalledTimes(1)
            const update = harness.session.updateMetadata.mock.calls.at(-1)![0] as (metadata: object) => object
            expect(update({})).toMatchObject({ lifecycleState: 'archived', archiveReason: 'Session crashed' })
            expect(exit).toHaveBeenCalledExactlyOnceWith(1)
        } finally { exit.mockRestore() }
    })

    it('emits completed for a natural launcher exit', async () => {
        await useRealLifecycle()
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        try {
            await runDsh({ workingDirectory: '/tmp/project' })
            expect(harness.session.sendSessionDeath).toHaveBeenCalledExactlyOnceWith('completed')
        } finally { exit.mockRestore() }
    })

    function liveDshSession(): { onSessionFound: (id: string) => void } {
        const call = harness.launcherConstructor.mock.calls[0]
        if (!call) throw new Error('expected a DshSession to be passed to the launcher')
        return call[0] as { onSessionFound: (id: string) => void }
    }

    function metadataAfterConfirmation(nativeId: string): Record<string, unknown> {
        liveDshSession().onSessionFound(nativeId)
        const update = harness.session.updateMetadata.mock.calls.at(-1)
        if (!update) throw new Error('expected onSessionFound to update metadata')
        const updater = update[0] as (metadata: Record<string, unknown>) => Record<string, unknown>
        return updater({})
    }

    it('registers the local handoff RPC for an active DSH resume', async () => {
        await runDsh({
            existingSessionId: 'hapi-session-dsh',
            resumeSessionId: 'dsh-session-1',
            startedBy: 'terminal',
            startingMode: 'remote',
            workingDirectory: '/tmp/project'
        })

        expect(harness.session.rpcHandlerManager.registerHandler).toHaveBeenCalledWith(
            RPC_METHODS.HandoffLocal,
            expect.any(Function)
        )
    })

    it('confirms the native id on a fresh launch and drops it after a fallback to a different id', async () => {
        await runDsh({ startedBy: 'terminal', workingDirectory: '/tmp/project' })

        expect(harness.bootstrapSession.mock.calls[0][0]).not.toHaveProperty('requireMetadataFlush')
        expect(metadataAfterConfirmation('d1')).toEqual({
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        })
        const afterFallback = metadataAfterConfirmation('d2')
        expect(afterFallback.dshSessionId).toBe('d2')
        expect('dshConfirmedNativeId' in afterFallback).toBe(false)
    })

    it('requires and verifies the metadata flush on a confirmed reopen', async () => {
        const prior = {
            path: '/tmp/project',
            host: 'localhost',
            flavor: 'dsh',
            machineId: 'm1',
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        }
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-dsh', metadata: prior },
            machineId: 'm1'
        })

        await runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' })

        const options = harness.bootstrapExistingSession.mock.calls[0][0]
        expect(options.requireMetadataFlush(prior)).toBe(true)
        expect(options.requireMetadataFlush({ ...prior, dshConfirmedNativeId: undefined })).toBe(false)

        harness.session.getMetadata.mockReturnValue({ dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } })
        await expect(runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' }))
            .rejects.toThrow('retained native-id confirmation')
    })

    it('re-confirms an unchanged native id on a same-machine DSH reopen', async () => {
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-dsh',
                metadata: {
                    path: '/tmp/project',
                    host: 'localhost',
                    flavor: 'dsh',
                    machineId: 'm1',
                    dshSessionId: 'd1',
                    dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
                }
            },
            machineId: 'm1'
        })
        await runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' })

        expect(metadataAfterConfirmation('d1')).toEqual({
            dshSessionId: 'd1',
            dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' }
        })
    })

    const ineligibleReopens = [
        ['cross-machine reopen', 'm2', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['missing prior machine id', 'm1', { flavor: 'dsh', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['prior flavor absent', 'm1', { machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['prior flavor null', 'm1', { flavor: null, machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['prior flavor is claude', 'm1', { flavor: 'claude', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd1'],
        ['resume switched to another native id', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd2'],
        ['resume fell back to a new native id', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1', dshConfirmedNativeId: { machineId: 'm1', sessionId: 'd1' } }, 'd2'],
        ['pre-upgrade row without a confirmation', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd1' }, 'd1'],
        ['second reopen of a previously rejected row', 'm1', { flavor: 'dsh', machineId: 'm1', dshSessionId: 'd2' }, 'd2']
    ] as const

    it.each(ineligibleReopens)('writes the native id without a confirmation for %s', async (_label, machineId, prior, confirmedId) => {
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-dsh', metadata: prior as never },
            machineId
        })
        await runDsh({ existingSessionId: 'hapi-session-dsh', workingDirectory: '/tmp/project' })

        const updated = metadataAfterConfirmation(confirmedId)
        expect(updated.dshSessionId).toBe(confirmedId)
        expect('dshConfirmedNativeId' in updated).toBe(false)
    })
})
