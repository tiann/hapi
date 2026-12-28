import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
    initializeTokenMock,
    maybeAutoStartServerMock,
    authAndSetupMachineIfNeededMock,
    listResumableSessionsMock,
    getLocalResumeTargetMock,
    handoffSessionToLocalMock,
    prepareSessionForLocalResumeMock,
    prepareExitedSessionForLocalResumeMock,
    stopLeftoverAgentMock,
    renderMock,
    runCodexMock,
    runClaudeMock,
    runGrokMock,
    runPiMock,
    runAgyMock,
    runDshMock,
    runOpencodeMock,
    runKimiMock,
    runCopilotMock,
    runCursorMock,
    existsSyncMock
} = vi.hoisted(() => ({
    initializeTokenMock: vi.fn(async () => {}),
    maybeAutoStartServerMock: vi.fn(async () => {}),
    authAndSetupMachineIfNeededMock: vi.fn(async () => ({ machineId: 'machine-1' })),
    listResumableSessionsMock: vi.fn(),
    getLocalResumeTargetMock: vi.fn(),
    handoffSessionToLocalMock: vi.fn(async () => {}),
    prepareSessionForLocalResumeMock: vi.fn(async () => {}),
    prepareExitedSessionForLocalResumeMock: vi.fn(),
    stopLeftoverAgentMock: vi.fn(),
    renderMock: vi.fn(),
    runCodexMock: vi.fn(async () => {}),
    runClaudeMock: vi.fn(async () => {}),
    runGrokMock: vi.fn(async () => {}),
    runPiMock: vi.fn(async () => {}),
    runAgyMock: vi.fn(async () => {}),
    runDshMock: vi.fn(async () => {}),
    runOpencodeMock: vi.fn(async () => {}),
    runKimiMock: vi.fn(async () => {}),
    runCopilotMock: vi.fn(async () => {}),
    runCursorMock: vi.fn(async () => {}),
    existsSyncMock: vi.fn(() => true)
}))

vi.mock('@/ui/tokenInit', () => ({ initializeToken: initializeTokenMock }))
vi.mock('@/utils/autoStartServer', () => ({ maybeAutoStartServer: maybeAutoStartServerMock }))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: authAndSetupMachineIfNeededMock }))
vi.mock('@/api/api', () => ({
    ApiClient: {
        create: async () => ({
            listResumableSessions: listResumableSessionsMock,
            getLocalResumeTarget: getLocalResumeTargetMock,
            handoffSessionToLocal: handoffSessionToLocalMock,
            prepareSessionForLocalResume: prepareSessionForLocalResumeMock,
            prepareExitedSessionForLocalResume: prepareExitedSessionForLocalResumeMock
        })
    }
}))
vi.mock('@/runner/resumeProcesses', () => ({ stopLeftoverAgent: stopLeftoverAgentMock }))
vi.mock('ink', () => ({ render: renderMock }))
vi.mock('@/ui/ink/ResumeSessionPicker', () => ({
    ResumeSessionPicker: 'ResumeSessionPicker'
}))
vi.mock('@/codex/runCodex', () => ({ runCodex: runCodexMock }))
vi.mock('@/claude/runClaude', () => ({ runClaude: runClaudeMock }))
vi.mock('@/grok/runGrok', () => ({ runGrok: runGrokMock }))
vi.mock('@/pi/runPi', () => ({ runPi: runPiMock }))
vi.mock('@/agy/runAgy', () => ({ runAgy: runAgyMock }))
vi.mock('@/dsh/runDsh', () => ({ runDsh: runDshMock }))
vi.mock('@/opencode/runOpencode', () => ({ runOpencode: runOpencodeMock }))
vi.mock('@/kimi/runKimi', () => ({ runKimi: runKimiMock }))
vi.mock('@/copilot/runCopilot', () => ({ runCopilot: runCopilotMock }))
vi.mock('@/cursor/runCursor', () => ({ runCursor: runCursorMock }))
vi.mock('node:fs', () => ({ existsSync: existsSyncMock }))

import { Flavors } from '@hapi/protocol/modes'
import { resumeCommand, storedMode } from './resume'

function createContext(commandArgs: string[]) {
    return {
        args: ['resume'].concat(commandArgs),
        subcommand: 'resume',
        commandArgs
    }
}

describe('resumeCommand', () => {
    beforeEach(() => {
        initializeTokenMock.mockClear()
        maybeAutoStartServerMock.mockClear()
        authAndSetupMachineIfNeededMock.mockClear()
        listResumableSessionsMock.mockReset()
        getLocalResumeTargetMock.mockReset()
        handoffSessionToLocalMock.mockClear()
        prepareSessionForLocalResumeMock.mockClear()
        prepareExitedSessionForLocalResumeMock.mockReset()
        stopLeftoverAgentMock.mockReset().mockResolvedValue([])
        renderMock.mockReset()
        renderMock.mockImplementation((element: { props?: { onSelect?: (sessionId: string) => void } }) => {
            queueMicrotask(() => element.props?.onSelect?.('picked-session'))
            return { unmount: vi.fn() }
        })
        runCodexMock.mockClear()
        runClaudeMock.mockClear()
        runGrokMock.mockClear()
        runPiMock.mockClear()
        runAgyMock.mockClear()
        runDshMock.mockClear()
        runOpencodeMock.mockClear()
        runKimiMock.mockClear()
        runCopilotMock.mockClear()
        runCursorMock.mockClear()
        existsSyncMock.mockReturnValue(true)
    })

    it.each(['--help', '-h'])('shows help for %s without contacting the hub', async (flag) => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        await resumeCommand.run(createContext([flag]))
        expect(String(log.mock.calls[0]?.[0])).toContain('hapi resume <session-id>')
        expect(initializeTokenMock).not.toHaveBeenCalled()
        expect(getLocalResumeTargetMock).not.toHaveBeenCalled()
        log.mockRestore()
    })

    it('resumes a Codex target by HAPI session id', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'codex-thread-1',
            model: 'gpt-5.4',
            modelReasoningEffort: 'xhigh',
            permissionMode: 'default',
            collaborationMode: 'default'
        })

        await resumeCommand.run(createContext(['hapi-session-1']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(prepareSessionForLocalResumeMock).not.toHaveBeenCalled()
        expect(runCodexMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-1',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'codex-thread-1',
            startedBy: 'terminal',
            permissionMode: 'default',
            model: 'gpt-5.4',
            modelReasoningEffort: 'xhigh',
            collaborationMode: 'default'
        })
    })

    it('tells the hub before it reopens an inactive Codex session', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-1',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            agentSessionId: 'codex-thread-1'
        })

        await resumeCommand.run(createContext(['hapi-session-1']))

        expect(prepareSessionForLocalResumeMock).toHaveBeenCalledWith('hapi-session-1')
        expect(prepareSessionForLocalResumeMock.mock.invocationCallOrder[0])
            .toBeLessThan(runCodexMock.mock.invocationCallOrder[0]!)
    })

    it('rejects resuming an active AGY session (turn could start before handoff)', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-agy',
            flavor: 'agy',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'agy-brain-1',
            model: 'gemini-3.1-pro',
            permissionMode: 'default'
        })

        try {
            await expect(resumeCommand.run(createContext(['hapi-session-agy']))).rejects.toThrow('process.exit:1')
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            expect(runAgyMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('is active'))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('tells why the hub refuses', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-1',
            flavor: 'claude',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            agentSessionId: 'claude-1'
        })
        prepareSessionForLocalResumeMock.mockRejectedValueOnce(Object.assign(new Error('Request failed with status code 409'), {
            response: { status: 409, data: { error: 'Session is being reopened right now', code: 'session_active' } }
        }))

        try {
            await expect(resumeCommand.run(createContext(['hapi-session-1']))).rejects.toThrow('process.exit:1')
            expect(runClaudeMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), 'Session is being reopened right now')
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('resumes an AGY target in remote mode instead of falling through to Cursor', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-agy',
            flavor: 'agy',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'agy-brain-1',
            model: 'gemini-3.1-pro',
            effort: 'high',
            permissionMode: 'plan'
        })

        await resumeCommand.run(createContext(['hapi-session-agy']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runAgyMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-agy',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'agy-brain-1',
            startedBy: 'terminal',
            permissionMode: 'plan',
            startingMode: 'remote',
            model: 'gemini-3.1-pro',
            effort: 'high'
        })
    })

    it('resumes a DSH target through the DSH launcher instead of falling through to Cursor', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-dsh',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'dsh-session-1',
        })

        await resumeCommand.run(createContext(['hapi-session-dsh']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-dsh',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'dsh-session-1',
            startedBy: 'terminal',
            startingMode: 'remote'
        })
    })

    it('hands off an active DSH target before starting its remote launcher', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-dsh-active',
            flavor: 'dsh',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'dsh-session-active'
        })

        await resumeCommand.run(createContext(['hapi-session-dsh-active']))

        expect(prepareExitedSessionForLocalResumeMock).not.toHaveBeenCalled()
        expect(handoffSessionToLocalMock).toHaveBeenCalledWith('hapi-session-dsh-active')
        expect(runDshMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-dsh-active',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'dsh-session-active',
            startedBy: 'terminal',
            startingMode: 'remote'
        })
    })

    it('resumes an inactive Claude target without handoff', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-2',
            flavor: 'claude',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: '11111111-1111-4111-8111-111111111111',
            model: 'sonnet',
            effort: 'high',
            permissionMode: 'default'
        })

        await resumeCommand.run(createContext(['hapi-session-2']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        // The hub clears a hub-authored archive before the reopen (#1911 guard).
        expect(prepareSessionForLocalResumeMock).toHaveBeenCalledWith('hapi-session-2')
        expect(prepareSessionForLocalResumeMock.mock.invocationCallOrder[0])
            .toBeLessThan(runClaudeMock.mock.invocationCallOrder[0]!)
        expect(runClaudeMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-2',
            workingDirectory: '/tmp/project',
            resumeSessionId: '11111111-1111-4111-8111-111111111111',
            startedBy: 'terminal',
            startingMode: 'local',
            permissionMode: 'default',
            model: 'sonnet',
            effort: 'high'
        })
    })

    it('resumes a Grok target in the native local TUI', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-grok',
            flavor: 'grok',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'grok-session-1',
            model: 'grok-4.5',
            effort: 'low',
            permissionMode: 'plan'
        })

        await resumeCommand.run(createContext(['hapi-session-grok']))

        expect(runGrokMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-grok',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'grok-session-1',
            startedBy: 'terminal',
            permissionMode: 'plan',
            startingMode: 'local',
            model: 'grok-4.5',
            effort: 'low'
        })
    })

    it('rejects an active Gemini target before handoff (no longer supported, leaves running session alone)', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-gemini',
            flavor: 'gemini',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'gemini-conv-1',
            model: 'gemini-2.5-pro',
            permissionMode: 'default'
        })

        try {
            await expect(resumeCommand.run(createContext(['hapi-session-gemini']))).rejects.toThrow('process.exit:1')
            // Regression (#953): the gemini guard must fire BEFORE handoff so an
            // active Gemini session is not stopped and then left failing locally.
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('no longer supported'))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('fails before launching when the target belongs to another machine', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-3',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-2',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'codex-thread-1'
        })

        try {
            await expect(resumeCommand.run(createContext(['hapi-session-3']))).rejects.toThrow('process.exit:1')
            expect(runCodexMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('another machine'))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it.each([
        { flavor: 'claude', active: false },
        { flavor: 'claude', active: true },
        { flavor: 'codex', active: false },
        { flavor: 'codex', active: true }
    ])('does not launch $flavor next to an agent that a killed process left running (active: $active)', async ({ flavor, active }) => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        stopLeftoverAgentMock.mockRejectedValue(new Error('may still be running'))
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-killed',
            flavor,
            directory: '/tmp/project',
            machineId: 'machine-1',
            active,
            thinking: false,
            controlledByUser: false,
            agentSessionId: '11111111-1111-4111-8111-111111111111'
        })

        try {
            await expect(resumeCommand.run(createContext(['hapi-session-killed']))).rejects.toThrow('process.exit:1')
            expect(stopLeftoverAgentMock).toHaveBeenCalledExactlyOnceWith('hapi-session-killed')
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), 'may still be running')
            for (const mock of [runClaudeMock, runCodexMock, handoffSessionToLocalMock, prepareSessionForLocalResumeMock]) {
                expect(mock).not.toHaveBeenCalled()
            }
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it.each([
        { flavor: 'claude', isGone: true, launch: runClaudeMock },
        { flavor: 'codex', isGone: true, launch: runCodexMock },
        { flavor: 'agy', isGone: true, launch: runAgyMock },
        { flavor: 'claude', isGone: false, launch: runClaudeMock, isHandedOff: true },
        { flavor: 'codex', isGone: false, launch: runCodexMock },
        { flavor: 'agy', isGone: false }
    ])('asks the hub first whether an active $flavor session is that of the process that is gone (it is: $isGone)', async ({ flavor, isGone, launch, isHandedOff = false }) => {
        vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never)
        const exited = [{ pid: 4242, processStartMarker: 'generation' }]
        stopLeftoverAgentMock.mockResolvedValue(exited)
        prepareExitedSessionForLocalResumeMock.mockResolvedValue(isGone)
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-gone',
            flavor,
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: true,
            thinking: true,
            controlledByUser: false,
            agentSessionId: '11111111-1111-4111-8111-111111111111'
        })

        try {
            await resumeCommand.run(createContext(['hapi-session-gone']))
            expect(prepareExitedSessionForLocalResumeMock).toHaveBeenCalledExactlyOnceWith('hapi-session-gone', { machineId: 'machine-1', exited })
            expect(handoffSessionToLocalMock).toHaveBeenCalledTimes(isHandedOff ? 1 : 0)
            expect(exitSpy).toHaveBeenCalledTimes(launch ? 0 : 1)
            for (const mock of [runClaudeMock, runCodexMock, runAgyMock]) expect(mock).toHaveBeenCalledTimes(mock === launch ? 1 : 0)
        } finally {
            vi.restoreAllMocks()
        }
    })

    it('resumes an inactive local target even when controlledByUser is sticky', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-4',
            flavor: 'claude',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: true,
            agentSessionId: '11111111-1111-4111-8111-111111111111',
            permissionMode: 'default'
        })

        try {
            await resumeCommand.run(createContext(['hapi-session-4']))

            expect(exitSpy).not.toHaveBeenCalled()
            expect(consoleErrorSpy).not.toHaveBeenCalled()
            expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
            expect(runClaudeMock).toHaveBeenCalledWith(expect.objectContaining({
                existingSessionId: 'hapi-session-4',
                resumeSessionId: '11111111-1111-4111-8111-111111111111'
            }))
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('uses the interactive picker when no session id is provided on a TTY', async () => {
        const originalIsTTY = process.stdin.isTTY
        Object.defineProperty(process.stdin, 'isTTY', {
            configurable: true,
            value: true
        })
        listResumableSessionsMock.mockResolvedValue([
            {
                sessionId: 'picked-session',
                flavor: 'codex',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: 'codex-thread-1',
                updatedAt: 2,
                name: 'Picked'
            }
        ])
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'picked-session',
            flavor: 'codex',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'codex-thread-1'
        })

        try {
            await resumeCommand.run(createContext([]))

            expect(renderMock).toHaveBeenCalledOnce()
            expect(getLocalResumeTargetMock).toHaveBeenCalledWith('picked-session')
            expect(runCodexMock).toHaveBeenCalledWith(expect.objectContaining({
                existingSessionId: 'picked-session',
                resumeSessionId: 'codex-thread-1'
            }))
        } finally {
            Object.defineProperty(process.stdin, 'isTTY', {
                configurable: true,
                value: originalIsTTY
            })
        }
    })

    it('resumes a Pi target with effort', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-pi',
            flavor: 'pi',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'pi-session-123',
            model: 'deepseek-v3',
            effort: 'high',
            permissionMode: 'yolo'
        })

        await resumeCommand.run(createContext(['hapi-session-pi']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runPiMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-pi',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'pi-session-123',
            startedBy: 'terminal',
            // Pi has no local TUI input path, so resume defaults to remote control.
            startingMode: 'remote',
            model: 'deepseek-v3',
            effort: 'high'
        })
    })

    it('resumes an OpenCode target in the native local TUI', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-opencode',
            flavor: 'opencode',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'opencode-session-1',
            model: 'gpt-5.4',
            permissionMode: 'yolo'
        })

        await resumeCommand.run(createContext(['hapi-session-opencode']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runOpencodeMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-opencode',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'opencode-session-1',
            startedBy: 'terminal',
            permissionMode: 'yolo',
            startingMode: 'local',
            model: 'gpt-5.4'
        })
    })

    it('resumes a Kimi target in the native local TUI', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-kimi',
            flavor: 'kimi',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'kimi-session-1',
            model: 'kimi-k2',
            effort: 'medium',
            permissionMode: 'default'
        })

        await resumeCommand.run(createContext(['hapi-session-kimi']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runKimiMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-kimi',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'kimi-session-1',
            startedBy: 'terminal',
            permissionMode: 'default',
            startingMode: 'local',
            model: 'kimi-k2',
            effort: 'medium'
        })
    })

    it('resumes a Copilot target with its agent mode', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-copilot',
            flavor: 'copilot',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'copilot-session-1',
            model: 'gpt-5.4',
            effort: 'low',
            permissionMode: 'read-only',
            copilotAgentMode: 'plan'
        })

        await resumeCommand.run(createContext(['hapi-session-copilot']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runCopilotMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-copilot',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'copilot-session-1',
            startedBy: 'terminal',
            permissionMode: 'read-only',
            startingMode: 'local',
            model: 'gpt-5.4',
            effort: 'low',
            copilotAgentMode: 'plan'
        })
    })

    it('resumes a Cursor target without a starting mode', async () => {
        getLocalResumeTargetMock.mockResolvedValue({
            sessionId: 'hapi-session-cursor',
            flavor: 'cursor',
            directory: '/tmp/project',
            machineId: 'machine-1',
            active: false,
            thinking: false,
            controlledByUser: false,
            agentSessionId: 'cursor-session-1',
            model: 'gpt-5.4',
            permissionMode: 'yolo'
        })

        await resumeCommand.run(createContext(['hapi-session-cursor']))

        expect(handoffSessionToLocalMock).not.toHaveBeenCalled()
        expect(runCursorMock).toHaveBeenCalledWith({
            existingSessionId: 'hapi-session-cursor',
            workingDirectory: '/tmp/project',
            resumeSessionId: 'cursor-session-1',
            startedBy: 'terminal',
            permissionMode: 'yolo',
            model: 'gpt-5.4'
        })
    })

    it('keeps the non-TTY fallback and asks for an explicit session id', async () => {
        const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)
        const originalIsTTY = process.stdin.isTTY
        Object.defineProperty(process.stdin, 'isTTY', {
            configurable: true,
            value: false
        })
        listResumableSessionsMock.mockResolvedValue([
            {
                sessionId: 'hapi-session-1',
                flavor: 'claude',
                directory: '/tmp/project',
                machineId: 'machine-1',
                active: false,
                thinking: false,
                controlledByUser: false,
                agentSessionId: 'claude-session-1',
                updatedAt: 1,
                promptTitle: 'Fix a redirect',
                firstUserMessage: 'Look at my browser'
            }
        ])

        try {
            await expect(resumeCommand.run(createContext([]))).rejects.toThrow('process.exit:1')
            expect(renderMock).not.toHaveBeenCalled()
            expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('Fix a redirect  /tmp/project  hapi-session-1'))
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), 'Run: hapi resume <session-id>')
        } finally {
            Object.defineProperty(process.stdin, 'isTTY', {
                configurable: true,
                value: originalIsTTY
            })
            consoleLogSpy.mockRestore()
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })
})

describe('storedMode', () => {
    it('keeps an offered mode, replaces a rejected one with the explicit default, and leaves no mode unset', () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            expect(storedMode(Flavors.kimi, 'yolo')).toBe('yolo')
            expect(warnSpy).not.toHaveBeenCalled()

            expect(storedMode(Flavors.codex, 'plan')).toBe('default')
            expect(warnSpy).toHaveBeenCalledTimes(1)
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('plan'))

            // AGY offers no `default` mode, so a rejected mode leaves the launcher's own default.
            expect(storedMode(Flavors.agy, 'yolo')).toBeUndefined()
            expect(warnSpy).toHaveBeenCalledTimes(2)

            expect(storedMode(Flavors.codex, undefined)).toBeUndefined()
            expect(warnSpy).toHaveBeenCalledTimes(2)
        } finally {
            warnSpy.mockRestore()
        }
    })
})
