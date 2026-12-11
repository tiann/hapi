import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import {
    createDisplayLinksCredentialSource,
    ensureDisplayLinksToken,
    purgeEmptyDisplayLinksToken,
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

    it('retries credential setup after access is restored without caching the failure', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-retry-'))
        const sessionsFile = join(root, 'sessions')
        writeFileSync(sessionsFile, 'not-a-directory')
        const sessionId = '9f2c1a10-1111-2222-3333-444455556666'
        const source = createDisplayLinksCredentialSource(sessionId, root)
        expect(source.peekStartup().ok).toBe(false)
        expect(() => source.getToken()).toThrow(/credential unavailable/i)

        // Restore write access: replace the blocking file with a real directory.
        rmSync(sessionsFile, { force: true })
        mkdirSync(sessionsFile, { recursive: true })
        const token = source.getToken()
        expect(token).toMatch(/^[0-9a-f]{64}$/)
        expect(source.getToken()).toBe(token)
    })

    it('reuses an existing credential and never overwrites via wx first-writer-wins', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-race-'))
        const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        const winner = 'aa'.repeat(32)
        writeFileSync(path, `${winner}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        expect(ensureDisplayLinksToken(sessionId, root)).toBe(winner)
        expect(ensureDisplayLinksToken(sessionId, root)).toBe(winner)
        expect(readFileSync(path, 'utf8').trim()).toBe(winner)
    })

    it('single-owner purge removes a legacy empty credential before mint', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-empty-'))
        const sessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })
        mkdirSync(`${path}.init`)
        writeFileSync(join(`${path}.init`, 'owner'), '1\nold\n', { encoding: 'utf8', mode: 0o600 })

        purgeEmptyDisplayLinksToken(sessionId, root)
        expect(existsSync(path)).toBe(false)
        expect(existsSync(`${path}.init`)).toBe(false)

        const first = ensureDisplayLinksToken(sessionId, root)
        expect(first).toMatch(/^[0-9a-f]{64}$/)
        expect(readFileSync(path, 'utf8').trim()).toBe(first)
        expect(ensureDisplayLinksToken(sessionId, root)).toBe(first)
    })

    it('credential-source construction purges empty before caching a token', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-source-purge-'))
        const sessionId = 'cccccccc-dddd-0000-1111-222233334444'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })

        const source = createDisplayLinksCredentialSource(sessionId, root)
        expect(existsSync(path)).toBe(false)
        const token = source.getToken()
        expect(token).toMatch(/^[0-9a-f]{64}$/)
        expect(readFileSync(path, 'utf8').trim()).toBe(token)
    })

    it('authorizes a disk replacement after the listener cached the first token', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-auth-refresh-'))
        const sessionId = 'eeeeeeee-ffff-0000-1111-222233334444'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        const source = createDisplayLinksCredentialSource(sessionId, root)
        const first = source.getToken()
        const replacement = 'bb'.repeat(32)
        writeFileSync(path, `${replacement}\n`, { encoding: 'utf8', mode: 0o600 })
        // Publisher reread disk and sends replacement; listener must refresh once.
        expect(() => source.authorizeProvided(replacement)).not.toThrow()
        expect(source.getToken()).toBe(replacement)
        expect(() => source.authorizeProvided(first)).toThrow(/unauthorized/i)
    })

    it('two processes minting the same missing file share one live credential', async () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-race2-'))
        const sessionId = 'cccccccc-dddd-eeee-ffff-000011112222'
        const barrier = join(root, 'go')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        const modulePath = resolve(__dirname, 'displayLinksAuth.ts')
        const worker = `
            import { existsSync } from 'node:fs';
            import { ensureDisplayLinksToken } from ${JSON.stringify(modulePath)};
            const deadline = Date.now() + 5000;
            while (!existsSync(${JSON.stringify(barrier)}) && Date.now() < deadline) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
            }
            process.stdout.write(ensureDisplayLinksToken(${JSON.stringify(sessionId)}, ${JSON.stringify(root)}));
        `
        const run = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise) => {
            const child = spawn('bun', ['-e', worker], { env: { ...process.env } })
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', (chunk) => { stdout += String(chunk) })
            child.stderr.on('data', (chunk) => { stderr += String(chunk) })
            child.on('close', (status) => resolvePromise({ status, stdout, stderr }))
        })
        const pending = Promise.all([run(), run()])
        // Release both workers together so exclusive link / wx contend for real.
        await new Promise((r) => setTimeout(r, 50))
        writeFileSync(barrier, 'go')
        const [a, b] = await pending
        expect(a.status, `a stderr: ${a.stderr}`).toBe(0)
        expect(b.status, `b stderr: ${b.stderr}`).toBe(0)
        expect(a.stdout).toMatch(/^[0-9a-f]{64}$/)
        expect(b.stdout).toBe(a.stdout)
        expect(readFileSync(join(root, 'sessions', sessionId, 'display-links.token'), 'utf8').trim()).toBe(a.stdout)
    })

    it('legacy empty at mint uses rename-over without an init lock', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-empty-legacy-'))
        const sessionId = 'dddddddd-eeee-ffff-0000-111122223333'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })
        const token = ensureDisplayLinksToken(sessionId, root)
        expect(token).toMatch(/^[0-9a-f]{64}$/)
        expect(readFileSync(path, 'utf8').trim()).toBe(token)
        expect(existsSync(`${path}.init`)).toBe(false)
    })
})
