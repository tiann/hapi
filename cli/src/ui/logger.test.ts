import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    DEFAULT_LOG_FLUSH_INTERVAL_MS,
    DEFAULT_LOG_FLUSH_THRESHOLD_BYTES,
    DEFAULT_LOG_MAX_FILE_BYTES,
    DEFAULT_LOG_MAX_ROTATED_FILES,
    Logger,
    createTimestampForLogEntry,
} from './logger'

describe('Logger', () => {
    let tempDir: string
    const originalDebug = process.env.DEBUG

    beforeEach(() => {
        tempDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        delete process.env.DEBUG
    })

    afterEach(() => {
        if (originalDebug === undefined) delete process.env.DEBUG
        else process.env.DEBUG = originalDebug
        vi.restoreAllMocks()
        rmSync(tempDir, { recursive: true, force: true })
    })

    it('exposes the expected default flush and rotation caps', () => {
        expect(DEFAULT_LOG_FLUSH_INTERVAL_MS).toBe(250)
        expect(DEFAULT_LOG_FLUSH_THRESHOLD_BYTES).toBe(16 * 1024)
        expect(DEFAULT_LOG_MAX_FILE_BYTES).toBe(20 * 1024 * 1024)
        expect(DEFAULT_LOG_MAX_ROTATED_FILES).toBe(2)
    })

    it('formats HH:MM:SS.mmm timestamps cleanly without invoking Intl.DateTimeFormat', () => {
        const intlSpy = vi.spyOn(Intl, 'DateTimeFormat')
        const date = new Date(2026, 11, 6, 7, 8, 9, 42)
        expect(createTimestampForLogEntry(date)).toBe('07:08:09.042')
        const midnight = new Date(2026, 11, 6, 0, 0, 0, 5)
        expect(createTimestampForLogEntry(midnight)).toBe('00:00:00.005')
        expect(intlSpy).not.toHaveBeenCalled()
    })

    it('debugLargeJson returns immediately without writing anything when DEBUG is unset', () => {
        const logFile = join(tempDir, 'prod.log')
        const log = new Logger({ logFilePath: logFile, syncWrite: true, registerExitHandlers: false })
        try {
            log.debugLargeJson('[test] huge payload', { big: 'x'.repeat(10_000), nested: [1, 2, 3] })
            expect(existsSync(logFile)).toBe(false)
        } finally {
            log.dispose()
        }
    })

    it('debugLargeJson writes truncated JSON when DEBUG is set', () => {
        process.env.DEBUG = '1'
        const logFile = join(tempDir, 'debug.log')
        const log = new Logger({ logFilePath: logFile, syncWrite: true, registerExitHandlers: false })
        try {
            log.debugLargeJson('[test] payload', { text: 'a'.repeat(200), usage: { tokens: 100 } }, 20)
            const content = readFileSync(logFile, 'utf-8')
            expect(content).toContain('[test] payload')
            expect(content).toContain('... [truncated for logs]')
            expect(content).not.toContain('"usage"')
        } finally {
            log.dispose()
        }
    })

    it('info spreads varargs instead of logging a wrapped array', () => {
        const consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
        const logFile = join(tempDir, 'info.log')
        const log = new Logger({ logFilePath: logFile, syncWrite: true, registerExitHandlers: false })
        try {
            log.info('plain message')
            log.info('with args', 'alpha', { count: 2 })
            const lines = readFileSync(logFile, 'utf-8').trim().split('\n')
            expect(lines).toHaveLength(2)
            expect(lines[0]).toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] plain message$/)
            expect(lines[0]).not.toContain('[]')
            expect(lines[1]).toContain('with args alpha {"count":2}')
            expect(consoleSpy).toHaveBeenCalledTimes(2)
        } finally {
            log.dispose()
        }
    })

    it('buffers writes asynchronously and flushes on timer, 16 KiB threshold, flush(), and flushSync()', async () => {
        const logFile = join(tempDir, 'buffered.log')
        const log = new Logger({
            logFilePath: logFile,
            syncWrite: false,
            flushIntervalMs: 60,
            flushThresholdBytes: 512,
            registerExitHandlers: false,
        })
        try {
            // Small write stays buffered until timer fires.
            log.debug('line-one')
            expect(existsSync(logFile)).toBe(false)

            await vi.waitFor(() => {
                expect(existsSync(logFile)).toBe(true)
                expect(readFileSync(logFile, 'utf-8')).toContain('line-one')
            }, { timeout: 1000, interval: 10 })

            // Threshold write (>= 512 bytes) flushes promptly without waiting for a long timer.
            const bigPayload = 'B'.repeat(600)
            log.debug(bigPayload)
            await vi.waitFor(() => {
                expect(readFileSync(logFile, 'utf-8')).toContain(bigPayload)
            }, { timeout: 1000, interval: 10 })

            // Explicit flush() drains pending lines.
            log.debug('explicit-flush-line')
            await log.flush()
            expect(readFileSync(logFile, 'utf-8')).toContain('explicit-flush-line')

            // flushSync() drains immediately without awaiting async I/O (exit/beforeExit path).
            log.debug('sync-exit-tail')
            log.flushSync()
            expect(readFileSync(logFile, 'utf-8')).toContain('sync-exit-tail')
        } finally {
            log.dispose()
        }
    })

    it('rotates log files into .1 and .2 and enforces the maxRotatedFiles disk cap', async () => {
        const logFile = join(tempDir, 'rotate.log')
        const log = new Logger({
            logFilePath: logFile,
            syncWrite: false,
            flushIntervalMs: 25,
            flushThresholdBytes: 64,
            maxFileBytes: 200,
            maxRotatedFiles: 2,
            registerExitHandlers: false,
        })
        try {
            // Write enough distinct chunks to trigger multiple rotations beyond 2 backups.
            for (let i = 0; i < 12; i += 1) {
                log.debug(`chunk-${i}-${'X'.repeat(80)}`)
                await log.flush()
            }

            expect(existsSync(logFile)).toBe(true)
            expect(existsSync(`${logFile}.1`)).toBe(true)
            expect(existsSync(`${logFile}.2`)).toBe(true)
            expect(existsSync(`${logFile}.3`)).toBe(false)

            // Most recent chunk is in the active log file.
            expect(readFileSync(logFile, 'utf-8')).toContain('chunk-11-')
        } finally {
            log.dispose()
        }
    })
})
