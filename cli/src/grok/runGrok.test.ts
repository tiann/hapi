import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveNewGrokAlias } from '@/agent/grokCommand'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { grokLoop } from './loop'
import { runGrok } from './runGrok'

vi.mock('@/agent/grokCommand', () => ({ resolveNewGrokAlias: vi.fn() }))
vi.mock('@/agent/sessionFactory', () => ({ bootstrapExistingSession: vi.fn(), bootstrapSession: vi.fn() }))
vi.mock('./loop', () => ({ grokLoop: vi.fn() }))
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: vi.fn() }))
vi.mock('@/agent/localHandoff', () => ({ registerLocalHandoffHandler: vi.fn() }))
vi.mock('@/agent/sessionConfigRpc', () => ({ registerSessionConfigRpc: vi.fn() }))
vi.mock('@/agent/runnerLifecycle', () => ({
    setControlledByUser: vi.fn(),
    createModeChangeHandler: vi.fn(),
    createRunnerLifecycle: () => ({
        registerProcessHandlers: vi.fn(),
        setSessionEndReason: vi.fn(),
        cleanupAndExit: vi.fn()
    })
}))

function bootstrapResult(metadata: { grokCommand?: 'agent' } = {}) {
    return {
        sessionInfo: { id: 'hapi-session' },
        session: { onUserMessage: vi.fn(), onCancelQueuedMessage: vi.fn() },
        metadata
    } as unknown as Awaited<ReturnType<typeof bootstrapSession>>
}

describe('Grok command selection', () => {
    beforeEach(() => {
        vi.resetAllMocks()
        vi.mocked(resolveNewGrokAlias).mockResolvedValue('agent')
        vi.mocked(bootstrapSession).mockImplementation(async (options) =>
            bootstrapResult(options.metadataOverrides as { grokCommand?: 'agent' }))
    })

    it('records the unified alias for a new chat', async () => {
        await runGrok({ startedBy: 'runner' })

        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({ command: 'agent' }))
    })

    it('keeps a native id resumed from the terminal on `grok`', async () => {
        await runGrok({ resumeSessionId: 'old-native-id' })

        expect(resolveNewGrokAlias).not.toHaveBeenCalled()
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({ command: undefined }))
    })

    it.each([undefined, 'agent'] as const)('reopens a saved session on its stored command (%s)', async (grokCommand) => {
        vi.mocked(bootstrapExistingSession).mockResolvedValue(bootstrapResult({ grokCommand }))

        await runGrok({ existingSessionId: 'hapi-session', resumeSessionId: 'old-native-id' })

        expect(resolveNewGrokAlias).not.toHaveBeenCalled()
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({ command: grokCommand }))
    })
})
