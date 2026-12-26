import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
    initializeTokenMock,
    maybeAutoStartServerMock,
    authAndSetupMachineIfNeededMock,
    assertCodexLocalSupportedMock,
    runCodexMock
} = vi.hoisted(() => ({
    initializeTokenMock: vi.fn(async () => {}),
    maybeAutoStartServerMock: vi.fn(async () => {}),
    authAndSetupMachineIfNeededMock: vi.fn(async () => {}),
    assertCodexLocalSupportedMock: vi.fn(),
    runCodexMock: vi.fn(async () => {})
}))

vi.mock('@/ui/tokenInit', () => ({
    initializeToken: initializeTokenMock
}))

vi.mock('@/utils/autoStartServer', () => ({
    maybeAutoStartServer: maybeAutoStartServerMock
}))

vi.mock('@/ui/auth', () => ({
    authAndSetupMachineIfNeeded: authAndSetupMachineIfNeededMock
}))

vi.mock('@/codex/shared/launch', () => ({
    resolveSharedCodex: assertCodexLocalSupportedMock
}))

vi.mock('@/codex/runCodex', () => ({
    runCodex: runCodexMock
}))

import { codexCommand, dclCommand } from './codex'

function createCommandContext(commandArgs: string[]) {
    return {
        args: ['codex', ...commandArgs],
        commandArgs
    }
}

describe('codexCommand', () => {
    beforeEach(() => {
        initializeTokenMock.mockClear()
        maybeAutoStartServerMock.mockClear()
        authAndSetupMachineIfNeededMock.mockClear()
        assertCodexLocalSupportedMock.mockClear()
        runCodexMock.mockClear()
    })

    it.each(['ask', 'accept-edits', 'plan', 'auto', 'dont-ask', 'bypass', 'default', 'read-only', 'yolo'])(
        'launches DeepSeek Code with permission mode %s', async permissionMode => {
            const commandArgs = ['resume', 'native-id', '--model', 'deepseek', '--effort', 'MINIMAL', '--permission-mode', permissionMode]
            await dclCommand.run({ args: ['dcl', ...commandArgs], commandArgs })

            expect(assertCodexLocalSupportedMock).toHaveBeenCalledWith('dcl')
            expect(runCodexMock).toHaveBeenCalledWith({
                flavor: 'dcl', resumeSessionId: 'native-id', model: 'deepseek',
                modelReasoningEffort: 'minimal', permissionMode
            })
        }
    )

    it.each(['--service-tier fast', '--collaboration-mode plan', '--permission-mode autoReview'])(
        'rejects Codex-only DCL options: %s', async (option) => {
            const error = vi.spyOn(console, 'error').mockImplementation(() => {})
            const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit') })
            try {
                const commandArgs = option.split(' ')
                await expect(dclCommand.run({ args: ['dcl', ...commandArgs], commandArgs })).rejects.toThrow('exit')
                expect(runCodexMock).not.toHaveBeenCalled()
                expect(error).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(commandArgs[0]))
            } finally {
                error.mockRestore()
                exit.mockRestore()
            }
        }
    )

    it('checks Codex version before starting a local session', async () => {
        await codexCommand.run(createCommandContext([]))

        expect(assertCodexLocalSupportedMock).toHaveBeenCalledOnce()
        expect(initializeTokenMock).toHaveBeenCalledOnce()
        expect(maybeAutoStartServerMock).toHaveBeenCalledOnce()
        expect(authAndSetupMachineIfNeededMock).toHaveBeenCalledOnce()
        expect(runCodexMock).toHaveBeenCalledWith({})
    })

    it('does not block local Codex startup on Hub auto-start readiness', async () => {
        maybeAutoStartServerMock.mockImplementationOnce(async () => {
            await new Promise(() => {})
        })

        await codexCommand.run(createCommandContext([]))

        expect(runCodexMock).toHaveBeenCalledOnce()
        expect(maybeAutoStartServerMock).toHaveBeenCalledWith({
            waitForReady: false,
            quiet: true
        })
    })

    it('checks Codex version before resuming a local session', async () => {
        await codexCommand.run(createCommandContext(['resume', 'session-123']))

        expect(assertCodexLocalSupportedMock).toHaveBeenCalledOnce()
        expect(runCodexMock).toHaveBeenCalledWith({
            resumeSessionId: 'session-123'
        })
    })

    it('resolves --last in the runtime instead of appending a second resume command to the TUI', async () => {
        await codexCommand.run(createCommandContext(['resume', '--last', 'continue here']))

        expect(assertCodexLocalSupportedMock).toHaveBeenCalledOnce()
        expect(runCodexMock).toHaveBeenCalledWith({
            resumeLast: true,
            codexArgs: ['continue here']
        })
    })

    it('checks shared protocol baseline for runner-started sessions', async () => {
        await codexCommand.run(createCommandContext(['--started-by', 'runner']))

        expect(assertCodexLocalSupportedMock).toHaveBeenCalledOnce()
        expect(runCodexMock).toHaveBeenCalledWith({
            startedBy: 'runner'
        })
    })

    it('forwards a valid --service-tier to runCodex', async () => {
        await codexCommand.run(createCommandContext(['--started-by', 'runner', '--service-tier', 'fast']))

        expect(runCodexMock).toHaveBeenCalledWith({
            startedBy: 'runner',
            serviceTier: 'fast'
        })
    })

    it('forwards a valid --collaboration-mode to runCodex', async () => {
        await codexCommand.run(createCommandContext(['--started-by', 'runner', '--collaboration-mode', 'plan']))

        expect(runCodexMock).toHaveBeenCalledWith({
            startedBy: 'runner',
            collaborationMode: 'plan'
        })
    })

    it('rejects an unsupported --service-tier value', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        try {
            await expect(
                codexCommand.run(createCommandContext(['--started-by', 'runner', '--service-tier', 'turbo']))
            ).rejects.toThrow('process.exit:1')
            expect(runCodexMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), 'Invalid --service-tier value')
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })

    it('accepts and normalizes a dynamic model reasoning effort', async () => {
        await codexCommand.run(createCommandContext([
            '--started-by',
            'runner',
            '--model-reasoning-effort',
            ' EXTREME '
        ]))

        expect(runCodexMock).toHaveBeenCalledWith({
            startedBy: 'runner',
            modelReasoningEffort: 'extreme'
        })
    })

    it('prints the upgrade error and exits when the local version check fails', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
            throw new Error(`process.exit:${code ?? 'undefined'}`)
        }) as never)

        assertCodexLocalSupportedMock.mockImplementationOnce(() => {
            throw new Error('Codex CLI 0.154.0+ is required')
        })

        try {
            await expect(codexCommand.run(createCommandContext([]))).rejects.toThrow('process.exit:1')

            expect(runCodexMock).not.toHaveBeenCalled()
            expect(consoleErrorSpy).toHaveBeenCalledWith(expect.any(String), 'Codex CLI 0.154.0+ is required')
        } finally {
            consoleErrorSpy.mockRestore()
            exitSpy.mockRestore()
        }
    })
})
