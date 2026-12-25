import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => ({
    ...await importOriginal<typeof import('node:child_process')>(),
    spawn: spawnMock
}))

const home = vi.hoisted(() => ({ path: '/nonexistent' }))
vi.mock('node:os', async (importOriginal) => ({
    ...await importOriginal<typeof import('node:os')>(),
    homedir: () => home.path
}))

import { chooseAgyTokenStorage, probeAgySignIn } from '@/modules/common/agyModels'
import { buildAgyAcpEnv } from './agyAcpBackend'

describe('agy token storage choice', () => {
    beforeEach(() => {
        home.path = mkdtempSync(join(tmpdir(), 'hapi-agy-token-'))
        const directory = join(home.path, '.gemini', 'antigravity-cli')
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'antigravity-oauth-token-unified'), '{}')
        vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', undefined)
        vi.stubEnv('SSH_CONNECTION', 'client')
        spawnMock.mockReset()
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(home.path, { recursive: true, force: true })
    })

    // Fake agy: signed in only through the listed storages.
    function fakeAgy(...signedIn: Array<'file' | 'default'>) {
        spawnMock.mockImplementation((_command, _args, options) => {
            const child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn()
            })
            const works = signedIn.includes(options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ? 'file' : 'default')
            queueMicrotask(() => {
                if (works) child.stdout.emit('data', Buffer.from('gemini-pro\tGemini Pro\n'))
                else child.stderr.emit('data', Buffer.from('Error: Please sign in to view available models.'))
                child.emit('close', works ? 0 : 1)
            })
            return child
        })
    }
    const signal = () => new AbortController().signal

    it('does not ask agy without a token file', async () => {
        rmSync(join(home.path, '.gemini'), { recursive: true })
        await chooseAgyTokenStorage(signal())
        expect(spawnMock).not.toHaveBeenCalled()
        expect(buildAgyAcpEnv().AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
    })

    it('chooses once before the first agy start', async () => {
        fakeAgy('file')
        await chooseAgyTokenStorage(signal())
        await chooseAgyTokenStorage(signal())
        expect(spawnMock).toHaveBeenCalledTimes(1)
        expect(buildAgyAcpEnv().AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
    })

    it.each([
        { signedIn: ['file'] as const, status: 'signed-in', file: 'true' },
        { signedIn: ['default'] as const, status: 'signed-in', file: undefined },
        // The file may hold another account than the keyring agy uses by default.
        { signedIn: ['file', 'default'] as const, status: 'signed-in', file: undefined },
        { signedIn: [] as const, status: 'signed-out', file: undefined },
    ])('after a sign-in check, $signedIn', async ({ signedIn, status, file }) => {
        fakeAgy(...signedIn)
        expect(await probeAgySignIn(signal())).toBe(status)
        const env = buildAgyAcpEnv()
        expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe(file)
        expect(env.GEMINI_FORCE_FILE_STORAGE).toBe('true')
        expect(env.SSH_CONNECTION).toBeUndefined()
    })

    it('does not report signed out when the token file check is inconclusive', async () => {
        fakeAgy()
        const signedOut = spawnMock.getMockImplementation()!
        spawnMock.mockImplementation((command, args, options) => {
            if (options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) throw new Error('spawn failed')
            return signedOut(command, args, options)
        })
        expect(await probeAgySignIn(signal())).toBe('inconclusive')
    })

    it('keeps an explicit user override', async () => {
        vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'true')
        fakeAgy('default')
        expect(await probeAgySignIn(signal())).toBe('signed-out')
        expect(spawnMock).toHaveBeenCalledTimes(1)
    })
})
