import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
    initializeTokenMock,
    maybeAutoStartServerMock,
    authAndSetupMachineIfNeededMock,
    runOpencodeMock
} = vi.hoisted(() => ({
    initializeTokenMock: vi.fn(async () => {}),
    maybeAutoStartServerMock: vi.fn(async () => {}),
    authAndSetupMachineIfNeededMock: vi.fn(async () => ({ machineId: 'machine-1' })),
    runOpencodeMock: vi.fn(async () => {})
}))

vi.mock('@/ui/tokenInit', () => ({ initializeToken: initializeTokenMock }))
vi.mock('@/utils/autoStartServer', () => ({ maybeAutoStartServer: maybeAutoStartServerMock }))
vi.mock('@/ui/auth', () => ({ authAndSetupMachineIfNeeded: authAndSetupMachineIfNeededMock }))
vi.mock('@/opencode/runOpencode', () => ({ runOpencode: runOpencodeMock }))

import { opencodeCommand } from './opencode'

describe('opencodeCommand', () => {
    let consoleErrorSpy: ReturnType<typeof vi.spyOn>
    let exitSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        vi.clearAllMocks()
        consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
        exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    })

    afterEach(() => {
        consoleErrorSpy.mockRestore()
        exitSpy.mockRestore()
    })

    it('prints the hub restoration message, not Axios\'s generic status text, for a 409 workspace conflict', async () => {
        const hubMessage = 'workspace missing Restore the workspace, then retry.'
        const axiosLikeError = Object.assign(new Error('Request failed with status code 409'), {
            response: { status: 409, data: { error: hubMessage, code: 'spawn_failed' } }
        })
        runOpencodeMock.mockRejectedValueOnce(axiosLikeError)

        await opencodeCommand.run({ args: ['opencode'], subcommand: 'opencode', commandArgs: [] } as never)

        expect(consoleErrorSpy).toHaveBeenCalledWith(expect.anything(), hubMessage)
        expect(exitSpy).toHaveBeenCalledWith(1)
    })

    it('falls back to the plain error message when there is no response body to extract', async () => {
        runOpencodeMock.mockRejectedValueOnce(new Error('local launch failed'))

        await opencodeCommand.run({ args: ['opencode'], subcommand: 'opencode', commandArgs: [] } as never)

        expect(consoleErrorSpy).toHaveBeenCalledWith(expect.anything(), 'local launch failed')
        expect(exitSpy).toHaveBeenCalledWith(1)
    })
})
