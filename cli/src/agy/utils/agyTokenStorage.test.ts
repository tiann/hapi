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
