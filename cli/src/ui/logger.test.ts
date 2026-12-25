import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { dir, readdirSyncSpy } = vi.hoisted(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { mkdtempSync } = require('node:fs') as typeof import('node:fs')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { tmpdir } = require('node:os') as typeof import('node:os')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { join: pathJoin } = require('node:path') as typeof import('node:path')
    return { dir: mkdtempSync(pathJoin(tmpdir(), 'hapi-cli-logger-')), readdirSyncSpy: vi.fn() }
})

vi.mock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>()
    readdirSyncSpy.mockImplementation(actual.readdirSync as (...args: unknown[]) => unknown)
    return { ...actual, readdirSync: readdirSyncSpy }
})

vi.mock('@/configuration', () => ({
    configuration: {
        happyHomeDir: dir,
        runnerStateFile: join(dir, 'runner.state.json'),
        runnerLockFile: join(dir, 'runner.state.json.lock'),
        logsDir: join(dir, 'logs'),
    },
}))

import { getLatestRunnerLog, listRunnerLogFiles } from './logger'

const logsDir = join(dir, 'logs')

function writeLog(file: string, modifiedSeconds: number): string {
    const path = join(logsDir, file)
    writeFileSync(path, '')
    utimesSync(path, modifiedSeconds, modifiedSeconds)
    return path
}

function writeRunnerState(runnerLogPath: string): void {
    writeFileSync(join(dir, 'runner.state.json'), JSON.stringify({
        pid: 1,
        httpPort: 1,
        startTime: '',
        startedWithCliVersion: '',
        runnerLogPath,
    }))
}

describe('runner log lookup', () => {
    beforeEach(() => {
        mkdirSync(logsDir, { recursive: true })
        readdirSyncSpy.mockClear()
    })

    afterEach(() => {
        rmSync(logsDir, { recursive: true, force: true })
        rmSync(join(dir, 'runner.state.json'), { force: true })
    })

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true })
    })

    it('returns the persisted log without scanning the logs directory', async () => {
        const persisted = writeLog('a-runner.log', 100)
        writeLog('b-runner.log', 200)
        writeRunnerState(persisted)

        expect((await getLatestRunnerLog())?.path).toBe(persisted)
        expect(readdirSyncSpy).not.toHaveBeenCalled()
    })

    it('falls back to the most recently modified log when the persisted one is gone', async () => {
        const newest = writeLog('a-runner.log', 200)
        writeLog('b-runner.log', 100)
        writeRunnerState(join(logsDir, 'gone-runner.log'))

        expect((await getLatestRunnerLog())?.path).toBe(newest)
    })

    it('lists the persisted log first, then the others by modification time', async () => {
        const persisted = writeLog('a-runner.log', 100)
        writeLog('b-runner.log', 200)
        writeLog('c-runner.log', 300)
        writeLog('d.log', 400)
        writeRunnerState(persisted)

        expect((await listRunnerLogFiles()).map((log) => log.file)).toEqual([
            'a-runner.log',
            'c-runner.log',
            'b-runner.log',
        ])
    })

    it('applies the limit when there is no runner state', async () => {
        writeLog('a-runner.log', 100)
        writeLog('b-runner.log', 300)
        writeLog('c-runner.log', 200)

        expect((await listRunnerLogFiles(2)).map((log) => log.file)).toEqual(['b-runner.log', 'c-runner.log'])
    })
})
