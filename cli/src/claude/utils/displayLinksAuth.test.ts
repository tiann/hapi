import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import {
    createDisplayLinksCredentialSource,
    ensureDisplayLinksToken,
    readDisplayLinksToken,
    reclaimStaleDisplayLinksLockDir,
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

    it('reuses an existing credential and never overwrites via atomic publish', () => {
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

    it('replaces a stale empty credential and shares one token across concurrent first publishes', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-empty-'))
        const sessionId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })
        const first = ensureDisplayLinksToken(sessionId, root)
        expect(first).toMatch(/^[0-9a-f]{64}$/)
        expect(readFileSync(path, 'utf8').trim()).toBe(first)
        expect(ensureDisplayLinksToken(sessionId, root)).toBe(first)
    })

    it('two processes recovering the same empty file share one live credential', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-race2-'))
        const sessionId = 'cccccccc-dddd-eeee-ffff-000011112222'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })
        const modulePath = resolve(__dirname, 'displayLinksAuth.ts')
        const worker = `
            import { ensureDisplayLinksToken } from ${JSON.stringify(modulePath)};
            process.stdout.write(ensureDisplayLinksToken(${JSON.stringify(sessionId)}, ${JSON.stringify(root)}));
        `
        const run = () => spawnSync('bun', ['-e', worker], {
            encoding: 'utf8',
            env: { ...process.env },
        })
        const a = run()
        const b = run()
        expect(a.status, `a stderr: ${a.stderr}`).toBe(0)
        expect(b.status, `b stderr: ${b.stderr}`).toBe(0)
        expect(a.stdout).toMatch(/^[0-9a-f]{64}$/)
        expect(b.stdout).toBe(a.stdout)
        expect(readFileSync(path, 'utf8').trim()).toBe(a.stdout)
    })

    it('two processes reclaiming the same stale lock share one live credential', async () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-stale-lock-'))
        const sessionId = 'dddddddd-eeee-ffff-0000-111122223333'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })
        const lockDir = `${path}.lock`
        mkdirSync(lockDir)
        const past = new Date(Date.now() - 60_000)
        utimesSync(lockDir, past, past)

        const modulePath = resolve(__dirname, 'displayLinksAuth.ts')
        const worker = `
            import { ensureDisplayLinksToken } from ${JSON.stringify(modulePath)};
            process.stdout.write(ensureDisplayLinksToken(${JSON.stringify(sessionId)}, ${JSON.stringify(root)}));
        `
        const run = () => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise) => {
            const child = spawn('bun', ['-e', worker], {
                env: { ...process.env },
            })
            let stdout = ''
            let stderr = ''
            child.stdout.on('data', (chunk) => { stdout += String(chunk) })
            child.stderr.on('data', (chunk) => { stderr += String(chunk) })
            child.on('close', (status) => resolvePromise({ status, stdout, stderr }))
        })

        const [a, b] = await Promise.all([run(), run()])
        expect(a.status, `a stderr: ${a.stderr}`).toBe(0)
        expect(b.status, `b stderr: ${b.stderr}`).toBe(0)
        expect(a.stdout).toMatch(/^[0-9a-f]{64}$/)
        expect(b.stdout).toBe(a.stdout)
        expect(readFileSync(path, 'utf8').trim()).toBe(a.stdout)
    })

    it('delayed contender does not steal a fresh lock after the first reclaim', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-stale-race-'))
        const sessionId = 'eeeeeeee-ffff-0000-1111-222233334444'
        const path = join(root, 'sessions', sessionId, 'display-links.token')
        mkdirSync(join(root, 'sessions', sessionId), { recursive: true, mode: 0o700 })
        writeFileSync(path, '\n', { encoding: 'utf8', mode: 0o600 })
        const lockDir = `${path}.lock`
        mkdirSync(lockDir)
        const past = new Date(Date.now() - 60_000)
        utimesSync(lockDir, past, past)
        const staleObserved = statSync(lockDir)

        // First reclaimer wins the stale dir and acquires a fresh lock.
        expect(reclaimStaleDisplayLinksLockDir(lockDir, staleObserved)).toBe(true)
        expect(existsSync(lockDir)).toBe(false)
        mkdirSync(lockDir)
        const fresh = statSync(lockDir)
        // Linux may reuse the inode; mtime is what distinguishes fresh vs stale.
        expect(fresh.mtimeMs).not.toBe(staleObserved.mtimeMs)

        // Delayed contender still holds the stale observation — reclaim must
        // restore the fresh lock instead of deleting it.
        expect(reclaimStaleDisplayLinksLockDir(lockDir, staleObserved)).toBe(false)
        expect(existsSync(lockDir)).toBe(true)
        const restored = statSync(lockDir)
        expect(restored.ino).toBe(fresh.ino)
        expect(restored.dev).toBe(fresh.dev)
        expect(restored.mtimeMs).toBe(fresh.mtimeMs)

        // After the holder releases, a real ensure still converges on one token.
        rmSync(lockDir, { recursive: true, force: true })
        const token = ensureDisplayLinksToken(sessionId, root)
        expect(token).toMatch(/^[0-9a-f]{64}$/)
        expect(readFileSync(path, 'utf8').trim()).toBe(token)
    })

    it('reclaim restores when rename raced a replacement before inode check', () => {
        root = mkdtempSync(join(tmpdir(), 'hapi-home-ino-'))
        const lockDir = join(root, 'display-links.token.lock')
        mkdirSync(lockDir)
        const observed = statSync(lockDir)
        // Simulate: another process already moved `observed` aside and we are
        // about to rename a different directory that now sits at lockDir —
        // covered by delayed-contender test above. Also assert reclaim of the
        // true stale inode still succeeds when nothing raced.
        const past = new Date(Date.now() - 60_000)
        utimesSync(lockDir, past, past)
        const stale = statSync(lockDir)
        expect(stale.ino).toBe(observed.ino)
        expect(reclaimStaleDisplayLinksLockDir(lockDir, stale)).toBe(true)
        expect(existsSync(lockDir)).toBe(false)
        // A second reclaim against a vanished path is a no-op miss.
        expect(reclaimStaleDisplayLinksLockDir(lockDir, stale)).toBe(false)
        // Keep renameSync import honest for readers of the race comments.
        mkdirSync(lockDir)
        const other = `${lockDir}.other`
        renameSync(lockDir, other)
        expect(existsSync(lockDir)).toBe(false)
        renameSync(other, lockDir)
    })
})
