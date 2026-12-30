import { beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => {
    const session = {
        rpcHandlerManager: { registerHandler: vi.fn() },
        keepAlive: vi.fn(),
        updateMetadata: vi.fn(),
        getMetadata: vi.fn(() => ({})),
        onUserMessage: vi.fn(),
        onCancelQueuedMessage: vi.fn()
    }
    const lifecycle = {
        registerProcessHandlers: vi.fn(),
        cleanupAndExit: vi.fn(async () => {}),
        markCrash: vi.fn(),
        setSessionEndReason: vi.fn()
    }

    return {
        session,
        lifecycle,
        bootstrapExistingSession: vi.fn(),
        bootstrapSession: vi.fn(),
        setControlledByUser: vi.fn(),
        createRunnerLifecycle: vi.fn(() => lifecycle),
        registerKillSessionHandler: vi.fn(),
        registerLocalHandoffHandler: vi.fn(),
        launcherLaunch: vi.fn(async () => {}),
        launcherConstructor: vi.fn(),
        museaiSessionConstructor: vi.fn(),
        getSession: vi.fn()
    }
})

vi.mock('@/api/api', () => ({
    ApiClient: {
        create: vi.fn(async () => ({ getSession: harness.getSession }))
    }
}))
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
vi.mock('@/agent/localHandoff', () => ({
    registerLocalHandoffHandler: harness.registerLocalHandoffHandler
}))
vi.mock('@/agent/sessionConfigRpc', () => ({
    resolveSessionConfigPermissionMode: vi.fn((mode: unknown) => mode)
}))
vi.mock('@/utils/invokedCwd', () => ({
    getInvokedCwd: vi.fn(() => '/tmp/project')
}))
vi.mock('@/ui/logger', () => ({
    logger: {
        getLogPath: vi.fn(() => '/tmp/museai-test/hapi.log'),
        debug: vi.fn(),
        warn: vi.fn()
    }
}))
vi.mock('./museaiRemoteLauncher', () => ({
    MuseaiRemoteLauncher: class {
        constructor(...args: unknown[]) {
            harness.launcherConstructor(...args)
        }

        async launch(): Promise<void> {
            await harness.launcherLaunch()
        }

        async kill(): Promise<void> {}
        async applyOperatingMode(): Promise<void> {}
    }
}))
vi.mock('./session', () => ({
    MuseaiSession: class {
        constructor(...args: unknown[]) {
            harness.museaiSessionConstructor(...args)
        }

        setModel(): void {}
        setModelReasoningEffort(): void {}
        pushKeepAlive(): void {}
        stopKeepAlive(): void {}
        setPermissionMode(): void {}
        setOperatingMode(): void {}
    }
}))

import { runMuseai } from './runMuseai'

describe('runMuseai', () => {
    beforeEach(() => {
        harness.session.rpcHandlerManager.registerHandler.mockClear()
        harness.bootstrapExistingSession.mockReset()
        harness.bootstrapSession.mockReset()
        harness.setControlledByUser.mockClear()
        harness.createRunnerLifecycle.mockClear()
        harness.registerKillSessionHandler.mockClear()
        harness.registerLocalHandoffHandler.mockClear()
        harness.launcherLaunch.mockClear()
        harness.launcherConstructor.mockClear()
        harness.museaiSessionConstructor.mockClear()
        harness.getSession.mockReset()
        harness.session.getMetadata.mockReturnValue({})
        harness.bootstrapSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: { id: 'hapi-session-fresh', metadata: {} },
            machineId: 'm1'
        })
    })

    it('rejects a bare native-ID resume without an existing HAPI session id, before creating one', async () => {
        await expect(runMuseai({ resumeSessionId: 'museai-native-1', workingDirectory: '/tmp/project' }))
            .rejects.toThrow('--resume is not supported without an existing, already-bound session')
        expect(harness.bootstrapSession).not.toHaveBeenCalled()
        expect(harness.bootstrapExistingSession).not.toHaveBeenCalled()
    })

    it('rejects a supplied native ID on an existing session with no native id bound yet, before bootstrap mutates it', async () => {
        harness.getSession.mockResolvedValue({ metadata: { flavor: 'museai', machineId: 'm1' } })

        await expect(runMuseai({
            existingSessionId: 'hapi-session-1',
            resumeSessionId: 'museai-native-other',
            workingDirectory: '/tmp/project'
        })).rejects.toThrow('has no bound conversation yet')
        expect(harness.bootstrapExistingSession).not.toHaveBeenCalled()
        expect(harness.launcherConstructor).not.toHaveBeenCalled()
    })

    it('rejects a supplied native ID that disagrees with the existing session\'s own conversation, before bootstrap mutates it', async () => {
        harness.getSession.mockResolvedValue({
            metadata: { flavor: 'museai', machineId: 'm1', museaiSessionId: 'museai-native-owned' }
        })

        await expect(runMuseai({
            existingSessionId: 'hapi-session-1',
            resumeSessionId: 'museai-native-other',
            workingDirectory: '/tmp/project'
        })).rejects.toThrow('Supplied --resume ID does not match')
        expect(harness.bootstrapExistingSession).not.toHaveBeenCalled()
        expect(harness.launcherConstructor).not.toHaveBeenCalled()
    })

    it('rejects a supplied native ID when the target row belongs to a different flavor', async () => {
        harness.getSession.mockResolvedValue({ metadata: { flavor: 'claude', machineId: 'm1' } })

        await expect(runMuseai({
            existingSessionId: 'hapi-session-1',
            resumeSessionId: 'museai-native-other',
            workingDirectory: '/tmp/project'
        })).rejects.toThrow('is not a Muse.ai session')
        expect(harness.bootstrapExistingSession).not.toHaveBeenCalled()
    })

    it('rejects an ordinary reopen (no resumeSessionId) when the target row belongs to a different flavor', async () => {
        harness.getSession.mockResolvedValue({ metadata: { flavor: 'claude', machineId: 'm1' } })

        await expect(runMuseai({
            existingSessionId: 'hapi-session-1',
            workingDirectory: '/tmp/project'
        })).rejects.toThrow('is not a Muse.ai session')
        expect(harness.bootstrapExistingSession).not.toHaveBeenCalled()
    })

    it('proceeds when the supplied native ID matches the existing session\'s own conversation', async () => {
        harness.getSession.mockResolvedValue({
            metadata: { flavor: 'museai', machineId: 'm1', museaiSessionId: 'museai-native-owned' }
        })
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-1',
                metadata: { flavor: 'museai', machineId: 'm1', museaiSessionId: 'museai-native-owned' }
            },
            machineId: 'm1'
        })

        await runMuseai({
            existingSessionId: 'hapi-session-1',
            resumeSessionId: 'museai-native-owned',
            workingDirectory: '/tmp/project'
        })

        expect(harness.launcherConstructor).toHaveBeenCalledOnce()
        expect(harness.launcherLaunch).toHaveBeenCalledOnce()
    })

    it('proceeds on an ordinary reopen with no resumeSessionId supplied', async () => {
        harness.getSession.mockResolvedValue({
            metadata: { flavor: 'museai', machineId: 'm1', museaiSessionId: 'museai-native-owned' }
        })
        harness.bootstrapExistingSession.mockResolvedValue({
            api: {},
            session: harness.session,
            sessionInfo: {
                id: 'hapi-session-1',
                metadata: { flavor: 'museai', machineId: 'm1', museaiSessionId: 'museai-native-owned' }
            },
            machineId: 'm1'
        })

        await runMuseai({ existingSessionId: 'hapi-session-1', workingDirectory: '/tmp/project' })

        expect(harness.launcherConstructor).toHaveBeenCalledOnce()
        expect(harness.launcherLaunch).toHaveBeenCalledOnce()
    })
})
