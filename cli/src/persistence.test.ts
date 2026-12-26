import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const { dir, processMocks } = vi.hoisted(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os') as typeof import('node:os')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pathJoin } = require('node:path') as typeof import('node:path')
    return {
        dir: mkdtempSync(pathJoin(tmpdir(), 'hapi-cli-settings-')),
        processMocks: {
            isProcessAlive: vi.fn<(pid: number) => boolean>(),
            getHapiRunnerProcessIdentity: vi.fn<(pid: number) => 'runner' | 'foreign' | 'unknown' | 'dead'>(),
            getProcessStartMarker: vi.fn<(pid: number) => string | null>(),
            getProcessHapiHome: vi.fn<(pid: number) => string | null>(),
        },
    }
})

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: dir,
        settingsFile: join(dir, 'settings.json'),
        privateKeyFile: join(dir, 'access.key'),
        runnerStateFile: join(dir, 'runner.state.json'),
        runnerLockFile: join(dir, 'runner.state.json.lock'),
        logsDir: join(dir, 'logs'),
    },
}))

vi.mock('@/utils/process', () => processMocks)

import { acquireRunnerLock, updateSettings } from './persistence'

describe('updateSettings', () => {
    afterEach(() => {
        try {
            rmSync(join(dir, 'settings.json'), { force: true })
            rmSync(join(dir, 'settings.json.lock'), { force: true })
        } catch {
            // ignore
        }
    })

    it('rejects corrupt settings.json and leaves the original bytes intact', async () => {
        const settingsFile = join(dir, 'settings.json')
        writeFileSync(settingsFile, '{not-json')

        await expect(
            updateSettings((current) => ({ ...current, apiUrl: 'http://should-not-write' }))
        ).rejects.toThrow()

        expect(readFileSync(settingsFile, 'utf8')).toBe('{not-json')
    })
})

describe('acquireRunnerLock', () => {
    const lockFile = join(dir, 'runner.state.json.lock')
    const ownPid = process.pid
    const ownMarker = 'own-start-marker'

    function metadata(overrides: Record<string, unknown> = {}): string {
        return JSON.stringify({
            version: 1,
            pid: 424242,
            startMarker: 'holder-start-marker',
            hapiHome: dir,
            ...overrides,
        })
    }

    beforeEach(() => {
        rmSync(lockFile, { force: true })
        processMocks.isProcessAlive.mockReset()
        processMocks.getHapiRunnerProcessIdentity.mockReset()
        processMocks.getProcessStartMarker.mockReset()
        processMocks.getProcessHapiHome.mockReset()
        processMocks.isProcessAlive.mockReturnValue(true)
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('foreign')
        processMocks.getProcessStartMarker.mockImplementation((pid) => (
            pid === ownPid ? ownMarker : 'holder-start-marker'
        ))
        processMocks.getProcessHapiHome.mockReturnValue(null)
    })

    afterEach(() => {
        rmSync(lockFile, { force: true })
    })

    it('replaces a stale lock whose PID is now a live foreign process', async () => {
        writeFileSync(lockFile, '424242')

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).not.toBeNull()
        await handle!.close()
        const acquired = JSON.parse(readFileSync(lockFile, 'utf8')) as Record<string, unknown>
        expect(acquired).toMatchObject({ version: 1, pid: ownPid, startMarker: ownMarker, hapiHome: dir })
    })

    it('replaces a lock held by a runner using another HAPI_HOME', async () => {
        writeFileSync(lockFile, '424242')
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('runner')
        processMocks.getProcessHapiHome.mockReturnValue(join(dir, 'other-home'))

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).not.toBeNull()
        await handle!.close()
        expect(JSON.parse(readFileSync(lockFile, 'utf8'))).toMatchObject({ pid: ownPid })
    })

    it('preserves a lock held by a runner using the same HAPI_HOME', async () => {
        writeFileSync(lockFile, '424242')
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('runner')
        processMocks.getProcessHapiHome.mockReturnValue(dir)

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).toBeNull()
        expect(readFileSync(lockFile, 'utf8')).toBe('424242')
    })

    it('preserves an unreadable holder identity instead of allowing a duplicate runner', async () => {
        writeFileSync(lockFile, '424242')
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('unknown')

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).toBeNull()
        expect(readFileSync(lockFile, 'utf8')).toBe('424242')
    })

    it('does not delete an empty or corrupt lock, including a lock being written concurrently', async () => {
        for (const content of ['', '{broken']) {
            writeFileSync(lockFile, content)

            const handle = await acquireRunnerLock(2, 0)

            expect(handle).toBeNull()
            expect(readFileSync(lockFile, 'utf8')).toBe(content)
        }
    })

    it('preserves a metadata lock held by a runner using the same HAPI_HOME', async () => {
        const content = metadata()
        writeFileSync(lockFile, content)
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('runner')

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).toBeNull()
        expect(readFileSync(lockFile, 'utf8')).toBe(content)
    })

    it('replaces a metadata lock whose start marker does not match the live PID', async () => {
        writeFileSync(lockFile, metadata({ startMarker: 'previous-start-marker' }))
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('runner')

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).not.toBeNull()
        await handle!.close()
        expect(JSON.parse(readFileSync(lockFile, 'utf8'))).toMatchObject({ pid: ownPid })
    })

    it('replaces a metadata lock that records another HAPI_HOME', async () => {
        writeFileSync(lockFile, metadata({ hapiHome: join(dir, 'other-home') }))
        processMocks.getHapiRunnerProcessIdentity.mockReturnValue('runner')

        const handle = await acquireRunnerLock(2, 0)

        expect(handle).not.toBeNull()
        await handle!.close()
        expect(JSON.parse(readFileSync(lockFile, 'utf8'))).toMatchObject({ pid: ownPid })
    })

    it('leaves a lock alone when another starter replaces it before removal', async () => {
        writeFileSync(lockFile, '424242')
        const replacement = metadata({ pid: ownPid, startMarker: ownMarker })
        let replaced = false
        processMocks.getHapiRunnerProcessIdentity.mockImplementation(() => {
            if (!replaced) {
                replaced = true
                writeFileSync(lockFile, replacement)
            }
            return 'foreign'
        })

        const handle = await acquireRunnerLock(1, 0)

        expect(handle).toBeNull()
        expect(readFileSync(lockFile, 'utf8')).toBe(replacement)
    })
})
