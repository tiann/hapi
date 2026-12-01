import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Logger } from './logger'

// Postmortem 2026-12-01 (oos-linux root disk fill): a runaway retry loop
// wrote thousands of lines/sec until a single CLI log file reached 19.8GB
// and filled the host's root filesystem. This is the backstop: once a
// logger's file hits its byte cap, it must stop growing, permanently, no
// matter how many more lines are thrown at it.
describe('Logger size cap', () => {
    let scratchDir: string

    afterEach(() => {
        if (scratchDir) rmSync(scratchDir, { recursive: true, force: true })
    })

    it('stops growing the file once the byte cap is reached, however many more lines are logged', () => {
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
        expect(sizeAfterSpam).toBeGreaterThanOrEqual(cap)
        // Bounded: cap, plus at most one line already in flight when the cap
        // was crossed, plus exactly one sentinel line.
        expect(sizeAfterSpam).toBeLessThan(cap * 2 + 500)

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

    it('logs normally while under the cap', () => {
        scratchDir = mkdtempSync(join(tmpdir(), 'hapi-logger-test-'))
        const logFilePath = join(scratchDir, 'test.log')
        const logger = new Logger(logFilePath, 100 * 1024 * 1024)

        logger.debug('hello world')

        const contents = readFileSync(logFilePath, 'utf8')
        expect(contents).toContain('hello world')
        expect(contents).not.toContain('log cap reached')
    })
})
