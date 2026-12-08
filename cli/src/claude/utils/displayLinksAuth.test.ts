import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ensureDisplayLinksToken, readDisplayLinksToken } from './displayLinksAuth'
import { resolveHapiHomeDir } from '@/configuration'

describe('display-links credential home', () => {
    const previousHome = process.env.HAPI_HOME
    let root: string | undefined

    afterEach(() => {
        if (previousHome === undefined) delete process.env.HAPI_HOME
        else process.env.HAPI_HOME = previousHome
        if (root) {
            rmSync(root, { recursive: true, force: true })
            root = undefined
        }
    })

    it('resolves a relative HAPI_HOME to an absolute path independent of cwd', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-rel-'))
        const homeName = 'rel-hapi-home'
        mkdirSync(join(root, homeName), { recursive: true })
        const previousCwd = process.cwd()
        try {
            process.chdir(root)
            process.env.HAPI_HOME = homeName
            const absolute = resolveHapiHomeDir()
            expect(absolute).toBe(resolve(root, homeName))
            const sessionId = '2acd2599-525c-4774-825f-09ce7802549d'
            const token = ensureDisplayLinksToken(sessionId)
            const subdir = join(root, 'nested-cwd')
            mkdirSync(subdir, { recursive: true })
            process.chdir(subdir)
            expect(readDisplayLinksToken(sessionId)).toBe(token)
        } finally {
            process.chdir(previousCwd)
        }
    })
})
