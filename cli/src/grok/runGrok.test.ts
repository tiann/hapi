import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Metadata } from '@/api/types'
import { resolveGrokRuntime, type GrokRuntime } from '@/agent/grokCliRuntime'
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory'
import { grokLoop } from './loop'
import { runGrok } from './runGrok'

vi.mock('@/agent/grokCliRuntime', () => ({ resolveGrokRuntime: vi.fn() }))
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

const unified: GrokRuntime = { command: 'agent', kind: 'unified' }
const legacy: GrokRuntime = { command: 'grok', kind: 'legacy' }

function bootstrapResult(metadata: Partial<Metadata> = {}) {
    return {
        sessionInfo: { id: 'hapi-session' },
        session: { onUserMessage: vi.fn(), onCancelQueuedMessage: vi.fn() },
        metadata
    } as unknown as Awaited<ReturnType<typeof bootstrapSession>>
}

describe('Grok Build entry', () => {
    beforeEach(() => { vi.resetAllMocks() })

    it.each(['terminal', 'runner'] as const)('uses the same resolved unified alias for a new %s session', async (startedBy) => {
        vi.mocked(resolveGrokRuntime).mockResolvedValue(unified)
        vi.mocked(bootstrapSession).mockResolvedValue(bootstrapResult())

        await runGrok({ startedBy })

        expect(bootstrapSession).toHaveBeenCalledWith(expect.objectContaining({
            flavor: 'grok', metadataOverrides: { grokRuntime: 'unified' }
        }))
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({
            runtime: unified, startingMode: startedBy === 'runner' ? 'remote' : 'local'
        }))
    })

    it('reopens an unmarked session with its saved native ID and the legacy runtime when available', async () => {
        vi.mocked(resolveGrokRuntime).mockResolvedValue(legacy)
        const old = bootstrapResult({ grokSessionId: 'original-native-id' })
        vi.mocked(bootstrapExistingSession).mockImplementation(async (options) => {
            await options.validateExistingMetadata?.(old.metadata)
            return old
        })

        await runGrok({ existingSessionId: 'hapi-session' })

        expect(resolveGrokRuntime).toHaveBeenCalledWith({ resume: true, requireUnified: false })
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({
            runtime: legacy, resumeSessionId: 'original-native-id'
        }))
    })

    it('requires unified for a marked session and refuses to start when it is unavailable', async () => {
        vi.mocked(resolveGrokRuntime).mockResolvedValue(null)
        const saved = bootstrapResult({ grokSessionId: 'original-native-id', grokRuntime: 'unified' })
        vi.mocked(bootstrapExistingSession).mockImplementation(async (options) => {
            await options.validateExistingMetadata?.(saved.metadata)
            return saved
        })

        await expect(runGrok({ existingSessionId: 'hapi-session' })).rejects.toThrow(/requires Grok Build 2.x/)
        expect(resolveGrokRuntime).toHaveBeenCalledWith({ resume: true, requireUnified: true })
        expect(grokLoop).not.toHaveBeenCalled()
        expect(bootstrapSession).not.toHaveBeenCalled()
    })

    it('requires ACP to confirm an older session before reopening it in the unified terminal', async () => {
        vi.mocked(resolveGrokRuntime).mockResolvedValue(unified)
        const saved = bootstrapResult({ grokSessionId: 'old-native-id', grokRuntime: 'legacy' })
        vi.mocked(bootstrapExistingSession).mockImplementation(async (options) => {
            await options.validateExistingMetadata?.(saved.metadata)
            return saved
        })

        await expect(runGrok({ existingSessionId: 'hapi-session' })).rejects.toThrow(/ACP can verify it/)
        expect(grokLoop).not.toHaveBeenCalled()

        await runGrok({ existingSessionId: 'hapi-session', startedBy: 'runner' })
        expect(grokLoop).toHaveBeenCalledWith(expect.objectContaining({
            runtime: unified, resumeSessionId: 'old-native-id', startingMode: 'remote'
        }))
    })

    it('refuses to attach a different native Grok chat to an existing HAPI session', async () => {
        vi.mocked(bootstrapExistingSession).mockImplementation(async (options) => {
            const saved = bootstrapResult({ grokSessionId: 'original-native-id' })
            await options.validateExistingMetadata?.(saved.metadata)
            return saved
        })

        await expect(runGrok({ existingSessionId: 'hapi-session', resumeSessionId: 'different-id' }))
            .rejects.toThrow(/does not match the saved HAPI session/)
        expect(grokLoop).not.toHaveBeenCalled()
    })
})
