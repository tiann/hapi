import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
    ensureDisplayLinksToken,
    readDisplayLinksToken,
    resolveDisplayLinksCredential,
} from './displayLinksAuth'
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

    it('expands a Windows-style leading-tilde HAPI_HOME before resolving', () => {
        // Env strings carry a real backslash after `~` (Windows `~\.hapi`).
        const winStyle = `~\\${'.hapi'}`
        const absolute = resolveHapiHomeDir({ HAPI_HOME: winStyle })
        // Must expand home — never leave a cwd-relative `~\.hapi` unresolved.
        expect(absolute).toBe(resolve(`${homedir()}\\.hapi`))
        expect(absolute.includes('~')).toBe(false)
    })

    it('reports credential setup failure without throwing', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-ro-'))
        // Make sessions a file so mkdirSync(sessions/<id>) fails.
        writeFileSync(join(root, 'sessions'), 'not-a-directory')
        const credential = resolveDisplayLinksCredential(
            '9f2c1a10-1111-2222-3333-444455556666',
            root,
        )
        expect(credential.ok).toBe(false)
        if (!credential.ok) {
            expect(credential.error).toMatch(/credential unavailable/i)
        }
    })
})
