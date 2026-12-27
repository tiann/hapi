import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    statSync,
    truncateSync,
    utimesSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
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

import { Logger, getLatestRunnerLog, listRunnerLogFiles } from './logger'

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

afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
})

// Postmortem 2026-12-01 (oos-linux root disk fill): a runaway retry loop
// wrote thousands of lines/sec until a single CLI log file reached 19.8GB
// and filled the host's root filesystem. This is the backstop: once a
// logger's file hits its byte cap, it must stop growing, permanently, no
// matter how many more lines are thrown at it.
describe('Logger size cap', () => {
    let scratchDir: string

    afterEach(() => {
        if (scratchDir) {
            rmSync(scratchDir, { recursive: true, force: true })
            scratchDir = ''
        }
    })

    it('stops growing the file once the byte cap is reached, however many more lines are logged', { timeout: 15_000 }, () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 500
        const logger = new Logger(logFilePath, cap)

        // Each line is well under the cap individually, but thousands of
        // them (the exact failure mode in the incident) must not add up
        // past it.
        for (let i = 0; i < 5_000; i++) {
            logger.debug('spam line', { i })
        }

        const sizeAfterSpam = statSync(logFilePath).size
        expect(sizeAfterSpam).toBeLessThanOrEqual(cap)

        // Logging thousands more after the cap must not grow the file further.
        for (let i = 0; i < 5_000; i++) {
            logger.debug('more spam after cap', { i })
        }
        expect(statSync(logFilePath).size).toBe(sizeAfterSpam)

        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain(`${cap} byte log cap reached`)
        // The sentinel line itself is written exactly once.
        expect(contents.split('byte log cap reached').length - 1).toBe(1)
    })

    it('refuses a single record larger than the remaining budget, keeping the file at or below the cap', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 400
        const logger = new Logger(logFilePath, cap)

        logger.debug('tiny')
        const sizeBeforeOversized = statSync(logFilePath).size
        expect(sizeBeforeOversized).toBeLessThan(cap)

        logger.debug('X'.repeat(2_000))

        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
        expect(readFileSync(logFilePath, 'utf8')).not.toContain('X'.repeat(50))

        logger.debug('short after oversized')
        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('short after oversized')
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
    })

    it('keeps later short records after skipping one that exceeds only the remaining budget', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 500
        const logger = new Logger(logFilePath, cap)

        for (let i = 0; i < 8; i++) {
            logger.debug('pad', { i, n: 'xxxx' })
        }
        const sizeAfterPad = statSync(logFilePath).size
        expect(sizeAfterPad).toBeGreaterThan(200)
        expect(sizeAfterPad).toBeLessThan(cap)

        // Fits an empty file's write budget, but not the space left after pad.
        logger.debug('M'.repeat(220))
        expect(readFileSync(logFilePath, 'utf8')).not.toContain('M'.repeat(40))

        logger.debug('short after remainder miss')
        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('short after remainder miss')
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
    })

    it('counts multibyte UTF-8 records against the remaining budget', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 280
        const logger = new Logger(logFilePath, cap)

        logger.debug('tiny')
        const sizeBefore = statSync(logFilePath).size
        const notice = `[00:00:00.000] [LOGGER] ${cap} byte log cap reached; suppressing further writes to this file\n`
        const remaining = cap - Buffer.byteLength(notice) - sizeBefore

        // U+1F4A9 is two UTF-16 code units and four UTF-8 bytes. Seventy of
        // them make a line whose JavaScript length still fits the remaining
        // budget while the UTF-8 byte length does not.
        const payload = '💩'.repeat(70)
        const line = `[00:00:00.000] ${payload} \n`
        expect(line.length).toBeLessThanOrEqual(remaining)
        expect(Buffer.byteLength(line)).toBeGreaterThan(remaining)

        logger.debug(payload)

        expect(statSync(logFilePath).size).toBe(sizeBefore)
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
        expect(readFileSync(logFilePath, 'utf8')).not.toContain('💩')
    })

    it('recreates a deleted capped log on the next write, still within the cap', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 500
        const logger = new Logger(logFilePath, cap)

        for (let i = 0; i < 5_000; i++) {
            logger.debug('spam line', { i })
        }
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
        expect(readFileSync(logFilePath, 'utf8')).toContain('log cap reached')

        rmSync(logFilePath)
        logger.debug('after operator deleted the capped log')

        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('after operator deleted the capped log')
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
    })

    it('resumes local writes after a capped log is truncated in place', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 500
        const logger = new Logger(logFilePath, cap)

        for (let i = 0; i < 5_000; i++) {
            logger.debug('spam line', { i })
        }
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
        expect(readFileSync(logFilePath, 'utf8')).toContain('log cap reached')

        truncateSync(logFilePath, 0)
        logger.debug('after operator truncated the capped log')

        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('after operator truncated the capped log')
        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
    })

    it('logs normally while under the cap', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const logger = new Logger(logFilePath, 100 * 1024 * 1024)

        logger.debug('hello world')

        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('hello world')
        expect(contents).not.toContain('log cap reached')
    })

    it('keeps sending to the remote debug server after the local file cap is reached — the two are independent', async () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const fetchSpy = vi.fn(async () => ({ ok: true }))
        vi.stubGlobal('fetch', fetchSpy)
        process.env.DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING = '1'
        process.env.HAPI_API_URL = 'http://example.invalid'

        try {
            const logger = new Logger(logFilePath, 50)

            for (let i = 0; i < 20; i++) {
                logger.debug('line', { i })
            }
            // Flush the fire-and-forget sendToRemoteServer() microtasks.
            await Promise.resolve()
            await Promise.resolve()

            // The local file stopped growing well before 20 lines, but remote
            // sending — a disk-space-independent debug channel — must not be
            // cut off by the local cap.
            expect(fetchSpy).toHaveBeenCalledTimes(20)
        } finally {
            delete process.env.DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING
            delete process.env.HAPI_API_URL
            vi.unstubAllGlobals()
        }
    })

    it('reconciles the byte counter after a partial append failure so later writes cannot pass the cap', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 500
        let failNextAppend = false
        const logger = new Logger(logFilePath, cap, (path, data) => {
            if (!failNextAppend) {
                appendFileSync(path, data)
                return
            }
            failNextAppend = false
            const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
            appendFileSync(path, buf.subarray(0, Math.max(1, Math.floor(buf.length / 2))))
            throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
        })

        logger.debug('tiny')
        const sizeBefore = statSync(logFilePath).size

        failNextAppend = true
        try {
            logger.debug('T'.repeat(240))
        } catch {
            // DEBUG mode may rethrow; production swallows.
        }

        expect(statSync(logFilePath).size).toBeGreaterThan(sizeBefore)

        for (let i = 0; i < 200; i++) {
            logger.debug('resume after partial write', { i })
        }

        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
    })

    it('seeds the byte budget from an existing file so a new Logger cannot grow past the cap', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const cap = 500
        writeFileSync(logFilePath, 'P'.repeat(490))

        const logger = new Logger(logFilePath, cap)
        logger.debug('X'.repeat(30))

        expect(statSync(logFilePath).size).toBeLessThanOrEqual(cap)
        expect(readFileSync(logFilePath, 'utf8')).not.toContain('X'.repeat(30))
    })

    it('resumes local writes after a failed first append once the filesystem recovers', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        let failNextAppend = true
        const logger = new Logger(logFilePath, 500, (path, data) => {
            if (failNextAppend) {
                failNextAppend = false
                throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
            }
            appendFileSync(path, data)
        })

        try {
            logger.debug('first append fails before the file exists')
        } catch {
            // DEBUG mode may rethrow; production swallows.
        }
        expect(existsSync(logFilePath)).toBe(false)

        logger.debug('recovered after space returned')

        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('recovered after space returned')
        expect(contents).not.toContain('log cap reached')
    })

    it('gives each default log file a unique path even when timestamps and PIDs match', () => {
        const first = new Logger()
        const second = new Logger()
        try {
            expect(first.logFilePath).not.toBe(second.logFilePath)
        } finally {
            rmSync(first.logFilePath, { force: true })
            rmSync(second.logFilePath, { force: true })
        }
    })
})

describe('runner log lookup', () => {
    beforeEach(() => {
        mkdirSync(logsDir, { recursive: true })
        readdirSyncSpy.mockClear()
    })

    afterEach(() => {
        rmSync(logsDir, { recursive: true, force: true })
        rmSync(join(dir, 'runner.state.json'), { force: true })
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
