import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const { dir, classifyRunnerOwnershipMock } = vi.hoisted(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os') as typeof import('node:os')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pathJoin } = require('node:path') as typeof import('node:path')
    return {
        dir: mkdtempSync(pathJoin(tmpdir(), 'hapi-cli-settings-')),
        classifyRunnerOwnershipMock: vi.fn<(record: { pid: number }) => 'owner' | 'stale' | 'unknown'>(),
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

vi.mock('@/runner/runnerOwnership', () => ({
    classifyRunnerOwnership: classifyRunnerOwnershipMock,
    getOwnRunnerRecord: () => ({ pid: process.pid, processGeneration: 'own-generation' }),
}))

import { setSettingsLockMaxAttemptsForTests } from '@hapi/protocol/settingsFileLock'
import { acquireRunnerLock, clearRunnerState, releaseRunnerLock, updateSettings } from './persistence'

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

describe('runner lock', () => {
    const lockFile = join(dir, 'runner.state.json.lock')
    const stateFile = join(dir, 'runner.state.json')
    const ownLock = { pid: process.pid, processGeneration: 'own-generation' }
    const readLock = () => JSON.parse(readFileSync(lockFile, 'utf8')) as unknown

    beforeEach(() => {
        rmSync(lockFile, { force: true })
        rmSync(stateFile, { force: true })
        classifyRunnerOwnershipMock.mockReset()
        classifyRunnerOwnershipMock.mockImplementation(({ pid }) => pid === 424242 ? 'stale' : 'owner')
    })

    it('creates the lock when none exists and removes it on release', async () => {
        const handle = await acquireRunnerLock(1, 0)

        expect(handle).not.toBeNull()
        expect(readLock()).toEqual(ownLock)
        await releaseRunnerLock(handle!)
        expect(existsSync(lockFile)).toBe(false)
    })

    it.each([
        ['PID-only', '424242', { pid: 424242, processGeneration: undefined }],
        ['JSON', '{"pid":424242,"processGeneration":"old"}', { pid: 424242, processGeneration: 'old' }],
    ])('replaces a stale %s lock', async (_format, content, record) => {
        writeFileSync(lockFile, content)

        const handle = await acquireRunnerLock(1, 0)

        expect(classifyRunnerOwnershipMock).toHaveBeenCalledWith(record)
        expect(handle).not.toBeNull()
        expect(readLock()).toEqual(ownLock)
        await handle!.close()
    })

    it.each(['', '\0\0\0', '{broken'])('replaces a lock truncated by a crash (%j)', async (content) => {
        writeFileSync(lockFile, content)

        const handle = await acquireRunnerLock(1, 0)

        expect(handle).not.toBeNull()
        expect(readLock()).toEqual(ownLock)
        await handle!.close()
    })

    it.each(['owner', 'unknown'] as const)('keeps a lock whose ownership is %s', async (ownership) => {
        writeFileSync(lockFile, '424242')
        classifyRunnerOwnershipMock.mockReturnValue(ownership)

        expect(await acquireRunnerLock(2, 0)).toBeNull()
        expect(readFileSync(lockFile, 'utf8')).toBe('424242')
    })

    it('lets only one of several starters replace the same stale lock', async () => {
        writeFileSync(lockFile, '424242')

        const handles = await Promise.all(Array.from({ length: 5 }, () => acquireRunnerLock(1, 0)))

        const acquired = handles.filter(handle => handle !== null)
        expect(classifyRunnerOwnershipMock).toHaveBeenCalledTimes(5)
        expect(acquired).toHaveLength(1)
        await acquired[0].close()
    })

    it('reports an abandoned guard as a failure unless a live runner holds the lock', async () => {
        const guard = `${lockFile}.hapi.lock`
        mkdirSync(guard)
        setSettingsLockMaxAttemptsForTests(0)
        try {
            await expect(acquireRunnerLock(2, 0)).rejects.toMatchObject({ code: 'ELOCKED' })

            writeFileSync(lockFile, '515151')
            await expect(acquireRunnerLock(2, 0)).resolves.toBeNull()
        } finally {
            setSettingsLockMaxAttemptsForTests(undefined)
            rmSync(guard, { recursive: true })
        }
    })

    it('does not release a lock that another runner has acquired', async () => {
        const handle = await acquireRunnerLock(1, 0)
        const otherLock = JSON.stringify({ pid: process.pid + 1 })
        writeFileSync(lockFile, otherLock)

        await releaseRunnerLock(handle!)

        expect(readFileSync(lockFile, 'utf8')).toBe(otherLock)
    })

    it('keeps the lock of a runner that is still starting when clearing old state', async () => {
        writeFileSync(stateFile, '{}')
        writeFileSync(lockFile, '515151')

        await clearRunnerState()

        expect(existsSync(stateFile)).toBe(false)
        expect(readFileSync(lockFile, 'utf8')).toBe('515151')
    })
})
