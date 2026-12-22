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

import { probeAgySignIn } from '@/modules/common/agyModels'
import { buildAgyAcpEnv } from './agyAcpBackend'

function probeEnv(): NodeJS.ProcessEnv {
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => { throw new Error('spawn captured') })
    void probeAgySignIn(new AbortController().signal).catch(() => {})
    return spawnMock.mock.calls[0][2].env
}

describe('stale agy token file', () => {
    beforeEach(() => {
        home.path = mkdtempSync(join(tmpdir(), 'hapi-agy-token-'))
        const directory = join(home.path, '.gemini', 'antigravity-cli')
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'antigravity-oauth-token-unified'), '{}')
        vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', undefined)
        spawnMock.mockReset()
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(home.path, { recursive: true, force: true })
    })

    // Fake agy: signed in only through the storage `works` names.
    function fakeAgy(works: 'file' | 'keyring' | 'neither') {
        spawnMock.mockImplementation((_command, _args, options) => {
            const child = Object.assign(new EventEmitter(), {
                stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn()
            })
            const storage = options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ? 'file' : 'keyring'
            queueMicrotask(() => {
                if (storage === works) child.stdout.emit('data', Buffer.from('gemini-pro\tGemini Pro\n'))
                else child.stderr.emit('data', Buffer.from('Error: Please sign in to view available models.'))
                child.emit('close', storage === works ? 0 : 1)
            })
            return child
        })
    }
    const probe = () => probeAgySignIn(new AbortController().signal)
    const acpUsesFile = () => buildAgyAcpEnv().AGY_CLI_FORCE_FILE_TOKEN_STORAGE === 'true'

    it('starts agy with whichever storage is signed in', async () => {
        fakeAgy('neither')
        expect(await probe()).toBe('signed-out')
        expect(acpUsesFile()).toBe(true)

        fakeAgy('keyring')
        expect(await probe()).toBe('signed-in')
        expect(acpUsesFile()).toBe(false)

        fakeAgy('file')
        expect(await probe()).toBe('signed-in')
        expect(acpUsesFile()).toBe(true)
    })

    it('keeps an explicit user override', async () => {
        vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'true')
        fakeAgy('keyring')
        expect(await probe()).toBe('signed-out')
        expect(spawnMock).toHaveBeenCalledTimes(1)
    })
})

describe.each([
    ['agy acp', () => buildAgyAcpEnv()],
    ['agy models probe', probeEnv]
])('%s token storage', (_name, buildEnv) => {
    beforeEach(() => {
        home.path = mkdtempSync(join(tmpdir(), 'hapi-agy-token-'))
        vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', undefined)
        vi.stubEnv('SSH_CONNECTION', 'client')
    })

    afterEach(() => {
        vi.unstubAllEnvs()
        rmSync(home.path, { recursive: true, force: true })
    })

    it('reads the token file agy 1.6 saved', () => {
        const directory = join(home.path, '.gemini', 'antigravity-cli')
        mkdirSync(directory, { recursive: true })
        writeFileSync(join(directory, 'antigravity-oauth-token-unified'), '{}')

        const env = buildEnv()

        expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('true')
        expect(env.GEMINI_FORCE_FILE_STORAGE).toBe('true')
        expect(env.SSH_CONNECTION).toBeUndefined()
    })

    it('leaves the keyring in use when there is no such file', () => {
        const env = buildEnv()

        expect(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBeUndefined()
        expect(env.GEMINI_FORCE_FILE_STORAGE).toBe('true')
    })
})
