import { afterEach, describe, expect, it, vi } from 'vitest'

const controlSession = vi.hoisted(() => vi.fn(async () => ({ sessionId: 'id', name: 'name' })))
vi.mock('@/modules/sessionControl/sessionControl', () => ({ controlSession }))
vi.mock('@/ui/tokenInit', () => ({ initializeToken: vi.fn() }))

import { sessionControlCommand } from './sessionControl'

const run = (type: Parameters<typeof sessionControlCommand>[0], ...commandArgs: string[]) =>
    sessionControlCommand(type).run({ args: [type, ...commandArgs], subcommand: type, commandArgs })

describe('sessionControlCommand', () => {
    afterEach(() => vi.restoreAllMocks())

    it('takes everything after the session id as the title', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {})

        await run('rename', 'abc', '- follow', '--help')

        expect(controlSession).toHaveBeenCalledWith('abc', { type: 'rename', name: '- follow --help' })
    })

    it('accepts a request id that starts with a dash', async () => {
        vi.spyOn(console, 'log').mockImplementation(() => {})

        await run('deny', 'abc', '-r1')

        expect(controlSession).toHaveBeenCalledWith('abc', { type: 'deny', requestId: '-r1' })
    })

    it('shows help without contacting the hub', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {})
        controlSession.mockClear()

        await run('delete', 'abc', '--help')

        expect(log.mock.calls.join()).toContain('hapi delete <session>')
        expect(controlSession).not.toHaveBeenCalled()
    })
})
