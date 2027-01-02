import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { corpus, names, repo, run, testTimeout } from './run'

const candidate = process.env.HAPI_PARITY_WRAPPER_BIN

it.skipIf(process.platform === 'win32')('isolates plain-turn when TMPDIR resolves to a colon path in a repo', async () => {
    const parent = mkdtempSync(resolve(tmpdir(), 'parity-checkout-'))
    try {
        execFileSync('git', ['init', '-q', '--template='], {
            cwd: parent,
            env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
        })
        const target = join(parent, 'temp:dir')
        mkdirSync(target)
        const alias = join(parent, 'alias')
        symlinkSync(target, alias)
        vi.stubEnv('TMPDIR', alias)

        const { channels } = await run('plain-turn')
        const post = channels['0/http'].find(row => (row as { event: string }).event === 'POST /cli/sessions')
        expect(post).toHaveProperty('args.0.body.metadata.path', '<tmp>/project')
        expect(post).not.toHaveProperty('args.0.body.metadata.canonicalProjectKey')
    } finally {
        vi.unstubAllEnvs()
        rmSync(parent, { recursive: true, force: true })
    }
}, testTimeout)

describe.each(names)('%s', name => {
    const golden = JSON.parse(readFileSync(join(corpus, name, 'golden.ts.json'), 'utf8'))
    it('matches the wrapper wire transcript and web decoding', async () => {
        expect(await run(name)).toEqual(golden)
    }, testTimeout)
    if (candidate) {
        it('matches the same golden with the supplied wrapper', async () => {
            expect(await run(name, resolve(repo, candidate))).toEqual(golden)
        }, testTimeout)
    }
})
