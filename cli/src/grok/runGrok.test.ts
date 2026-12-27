import { beforeEach, describe, expect, it, vi } from 'vitest'
import { requireGrokExecutable, resolveNewGrokCommand } from '@/agent/grokCommand'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { grokLoop } from './loop'
import { runGrok } from './runGrok'

vi.mock('@/agent/grokCommand', () => ({ resolveNewGrokCommand: vi.fn(), requireGrokExecutable: vi.fn() }))
vi.mock('@/agent/sessionFactory', () => ({ bootstrapExistingSession: vi.fn(), bootstrapSession: vi.fn() }))
vi.mock('./loop', () => ({ grokLoop: vi.fn() }))
vi.mock('@/claude/registerKillSessionHandler', () => ({ registerKillSessionHandler: vi.fn() }))
vi.mock('@/claude/utils/startHappyServer', () => ({ startDisplayLinksLoopback: vi.fn() }))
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
        vi.mocked(resolveNewGrokCommand).mockResolvedValue({ alias: 'agent', executable: '/opt/unified/agent' })
        vi.mocked(requireGrokExecutable).mockImplementation((alias) => `/opt/grok/bin/${alias ?? 'grok'}`)
        vi.mocked(bootstrapSession).mockImplementation(async (options) =>
            bootstrapResult(options.metadataOverrides as { grokCommand?: 'agent' }))
    })

    it('records the unified alias for a new chat', async () => {
        await runGrok({ startedBy: 'runner' })

        expect(bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({ metadataOverrides: { grokCommand: 'agent' } }))
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({ command: '/opt/unified/agent' }))
    })

    it('reports a missing CLI before creating a HAPI session', async () => {
        vi.mocked(resolveNewGrokCommand).mockResolvedValue(undefined)
        vi.mocked(requireGrokExecutable).mockImplementation(() => { throw new Error('not installed') })

        await expect(runGrok()).rejects.toThrow('not installed')

        expect(bootstrapSession).not.toHaveBeenCalled()
    })

    it.each([
        [undefined, undefined],
        ['hapi-session', undefined],
        ['hapi-session', 'agent']
    ] as const)('resumes on the original command (HAPI session %s, alias %s)', async (existingSessionId, grokCommand) => {
        vi.mocked(bootstrapExistingSession).mockResolvedValue(bootstrapResult({ grokCommand }))

        await runGrok({ existingSessionId, resumeSessionId: 'old-native-id' })

        expect(resolveNewGrokCommand).not.toHaveBeenCalled()
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({ command: `/opt/grok/bin/${grokCommand ?? 'grok'}` }))
    })
})
