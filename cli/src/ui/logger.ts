/**
 * Design decisions:
 * - Logging should be done only through file for debugging, otherwise we might disturb the claude session when in interactive mode
 * - Use info for logs that are useful to the user - this is our UI
 * - File output location: ~/.handy/logs/<date time in local timezone>.log
 */

import chalk from 'chalk'
import { appendFileSync } from 'fs'
import { configuration } from '@/configuration'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { readRunnerState } from '@/persistence'

// Postmortem 2026-12-01: a runaway retry loop in runnerLifecycle.ts wrote
// thousands of lines/sec to its log file for ~8 hours, growing it to 19.8GB
// and filling the host's root filesystem, which crashed the production hub
// (SQLITE_FULL). This cap is the backstop for that failure mode in general —
// whatever future bug causes unbounded rapid logging, no single CLI log file
// can grow past this size, ever.
const MAX_LOG_FILE_BYTES = 100 * 1024 * 1024

/**
 * Consistent date/time formatting functions
 */
function createTimestampForFilename(date: Date = new Date()): string {
  return date.toLocaleString('sv-SE', { 
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    year: 'numeric',
    month: '2-digit', 
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).replace(/[: ]/g, '-').replace(/,/g, '')
    + '-pid-' + process.pid
    // Second resolution plus PID is not unique across PID namespaces that
    // share a log directory, and a reused PID can collide in the same second.
    + '-' + randomBytes(4).toString('hex')
}

function createTimestampForLogEntry(date: Date = new Date()): string {
  return date.toLocaleTimeString('en-US', { 
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3
  })
}

function getSessionLogPath(): string {
  const timestamp = createTimestampForFilename()
  const filename = configuration.isRunnerProcess ? `${timestamp}-runner.log` : `${timestamp}.log`
  return join(configuration.logsDir, filename)
}

export class Logger {
  private dangerouslyUnencryptedServerLoggingUrl: string | undefined
  private bytesWrittenToFile = 0
  private capSentinelWritten = false
  private capNoticeReserveBytes: number | null = null

  constructor(
    public readonly logFilePath = getSessionLogPath(),
    // Overridable only so tests can exercise the cap without writing 100MB.
    private readonly maxLogFileBytes: number = MAX_LOG_FILE_BYTES,
    // Overridable only so tests can simulate a partial append + ENOSPC.
    private readonly appendFile: (path: string, data: string | Uint8Array) => void = (path, data) => {
      appendFileSync(path, data)
    }
  ) {
    // Remote logging enabled only when explicitly set with API URL
    if (process.env.DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING
      && process.env.HAPI_API_URL) {
      this.dangerouslyUnencryptedServerLoggingUrl = process.env.HAPI_API_URL
      console.log(chalk.yellow('[REMOTE LOGGING] Sending logs to server for AI debugging'))
    }

    // Seed from disk so a Logger opened on an existing file cannot treat the
    // cap as unused and grow past it on the first append.
    this.refreshFileSizeFromDisk()
  }

  // Use local timezone for simplicity of locating the logs,
  // in practice you will not need absolute timestamps
  localTimezoneTimestamp(): string {
    return createTimestampForLogEntry()
  }

  debug(message: string, ...args: unknown[]): void {
    this.logToFile(`[${this.localTimezoneTimestamp()}]`, message, ...args)

    // NOTE: @kirill does not think its a good ideas,
    // as it will break us using claude in interactive mode.
    // Instead simply open the debug file in a new editor window.
    //
    // Also log to console in development mode
    // if (process.env.DEBUG) {
    //   this.logToConsole('debug', '', message, ...args)
    // }
  }

  debugLargeJson(
    message: string,
    object: unknown,
    maxStringLength: number = 100,
    maxArrayLength: number = 10,
  ): void {
    if (!process.env.DEBUG) {
      this.debug(`In production, skipping message inspection`)
    }

    // Some of our messages are huge, but we still want to show them in the logs
    const truncateStrings = (obj: unknown): unknown => {
      if (typeof obj === 'string') {
        return obj.length > maxStringLength 
          ? obj.substring(0, maxStringLength) + '... [truncated for logs]'
          : obj
      }
      
      if (Array.isArray(obj)) {
        const truncatedArray = obj.map(item => truncateStrings(item)).slice(0, maxArrayLength)
        if (obj.length > maxArrayLength) {
          truncatedArray.push(`... [truncated array for logs up to ${maxArrayLength} items]` as unknown)
        }
        return truncatedArray
      }
      
      if (obj && typeof obj === 'object') {
        const result: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(obj)) {
          if (key === 'usage') {
            // Drop usage, not generally useful for debugging
            continue
          }
          result[key] = truncateStrings(value)
        }
        return result
      }
      
      return obj
    }

    const truncatedObject = truncateStrings(object)
    const json = JSON.stringify(truncatedObject, null, 2)
    this.logToFile(`[${this.localTimezoneTimestamp()}]`, message, '\n', json)
  }
  
  info(message: string, ...args: unknown[]): void {
    this.logToConsole('info', '', message, ...args)
    this.debug(message, args)
  }
  
  infoDeveloper(message: string, ...args: unknown[]): void {
    // Always write to debug
    this.debug(message, ...args)
    
    // Write to info if DEBUG mode is on
    if (process.env.DEBUG) {
      this.logToConsole('info', '[DEV]', message, ...args)
    }
  }
  
  warn(message: string, ...args: unknown[]): void {
    this.logToConsole('warn', '', message, ...args)
    this.debug(`[WARN] ${message}`, ...args)
  }
  
  getLogPath(): string {
    return this.logFilePath
  }
  
  private logToConsole(level: 'debug' | 'error' | 'info' | 'warn', prefix: string, message: string, ...args: unknown[]): void {
    switch (level) {
      case 'debug': {
        console.log(chalk.gray(prefix), message, ...args)
        break
      }

      case 'error': {
        console.error(chalk.red(prefix), message, ...args)
        break
      }

      case 'info': {
        console.log(chalk.blue(prefix), message, ...args)
        break
      }

      case 'warn': {
        console.log(chalk.yellow(prefix), message, ...args)
        break
      }

      default: {
        this.debug('Unknown log level:', level)
        console.log(chalk.blue(prefix), message, ...args)
        break
      }
    }
  }

  private async sendToRemoteServer(level: string, message: string, ...args: unknown[]): Promise<void> {
    if (!this.dangerouslyUnencryptedServerLoggingUrl) return
    
    try {
      await fetch(this.dangerouslyUnencryptedServerLoggingUrl + '/logs-combined-from-cli-and-mobile-for-simple-ai-debugging', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          timestamp: new Date().toISOString(),
          level,
          message: `${message} ${args.map(a => 
            typeof a === 'object' ? JSON.stringify(a, null, 2) : String(a)
          ).join(' ')}`,
          source: 'cli',
          platform: process.platform
        })
      })
    } catch (error) {
      // Silently fail to avoid disrupting the session
    }
  }

  private logToFile(prefix: string, message: string, ...args: unknown[]): void {
    const logLine = `${prefix} ${message} ${args.map(arg =>
      typeof arg === 'string' ? arg : JSON.stringify(arg)
    ).join(' ')}\n`

    // Send to remote server if configured. This is independent of local disk
    // space (opt-in via two env vars; see constructor) — the byte cap below
    // guards local file writes only, so it must never also cut off the one
    // channel that stays visible during the kind of runaway-logging incident
    // the cap exists to contain.
    if (this.dangerouslyUnencryptedServerLoggingUrl) {
      // Determine log level from prefix
      let level = 'info'
      if (prefix.includes(this.localTimezoneTimestamp())) {
        level = 'debug'
      }
      // Fire and forget, with explicit .catch to prevent unhandled rejection
      this.sendToRemoteServer(level, message, ...args).catch(() => {
        // Silently ignore remote logging errors to prevent loops
      })
    }

    // Hard disk-fill backstop (see MAX_LOG_FILE_BYTES above). Check the next
    // record's UTF-8 size against the remaining budget *before* appending so
    // a single oversized or multibyte line cannot push the file past the cap.
    // Reserve room for the one-time notice; write the notice only if it fits.
    const recordBytes = Buffer.byteLength(logLine)
    const noticeBytes = this.reservedCapNoticeBytes()
    const writeBudget = Math.max(0, this.maxLogFileBytes - noticeBytes)

    if (!this.refreshFileSizeFromDisk()) {
      // Size is unknown: skip both the record and the cap notice until a
      // later call can verify the file. A missing file is treated as empty.
      return
    }

    // The sentinel tracks the current file, not the logger lifetime. If an
    // operator deletes or truncates a capped log, later records may resume.
    if (this.capSentinelWritten && writeBudget - this.bytesWrittenToFile >= this.minUsefulRecordBytes()) {
      this.capSentinelWritten = false
    }

    if (this.capSentinelWritten) {
      return
    }

    const remainingBudget = writeBudget - this.bytesWrittenToFile
    if (recordBytes > remainingBudget) {
      // Skip only this record. A later shorter diagnostic may still fit.
      this.sealIfNoUsefulRecordFits(writeBudget)
      return
    }

    // Handle async file path
    try {
      this.appendFile(this.logFilePath, logLine)
      this.bytesWrittenToFile += recordBytes
      this.sealIfNoUsefulRecordFits(writeBudget)
    } catch (appendError) {
      // appendFileSync can persist a prefix and then throw ENOSPC. The
      // success-only counter would then understate the file, and later
      // writes could pass the cap once space returns.
      this.refreshFileSizeFromDisk()
      if (process.env.DEBUG) {
        console.error('[DEV MODE ONLY THROWING] Failed to append to log file:', appendError)
        throw appendError
      }
      // In production, fail silently to avoid disturbing Claude session
    }
  }

  private refreshFileSizeFromDisk(): boolean {
    try {
      this.bytesWrittenToFile = statSync(this.logFilePath).size
      return true
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined
      if (code === 'ENOENT') {
        this.bytesWrittenToFile = 0
        return true
      }
      return false
    }
  }

  private capNoticeLine(): string {
    return `[${this.localTimezoneTimestamp()}] [LOGGER] ${this.maxLogFileBytes} byte log cap reached; suppressing further writes to this file\n`
  }

  private reservedCapNoticeBytes(): number {
    if (this.capNoticeReserveBytes === null) {
      this.capNoticeReserveBytes = Buffer.byteLength(this.capNoticeLine())
    }
    return this.capNoticeReserveBytes
  }

  private minUsefulRecordBytes(): number {
    // Smallest debug() line: timestamp prefix, empty message, trailing space
    // and newline. If less than this remains, no later record can fit.
    return Buffer.byteLength(`[${this.localTimezoneTimestamp()}]  \n`)
  }

  private sealIfNoUsefulRecordFits(writeBudget: number): void {
    if (writeBudget - this.bytesWrittenToFile < this.minUsefulRecordBytes()) {
      this.writeCapSentinelIfFits()
    }
  }

  private writeCapSentinelIfFits(): void {
    if (this.capSentinelWritten) {
      return
    }
    this.capSentinelWritten = true
    const notice = this.capNoticeLine()
    const actualNoticeBytes = Buffer.byteLength(notice)
    if (this.bytesWrittenToFile + actualNoticeBytes > this.maxLogFileBytes) {
      return
    }
    try {
      this.appendFile(this.logFilePath, notice)
      this.bytesWrittenToFile += actualNoticeBytes
    } catch {
      this.refreshFileSizeFromDisk()
    }
  }
}

// Will be initialized immideately on startup
export let logger = new Logger()

/**
 * Information about a log file on disk
 */
export type LogFileInfo = {
  file: string;
  path: string;
  modified: Date;
};

/**
 * List runner log files in descending modification time order, with the log
 * recorded in the runner state (if it still exists) first.
 * Returns up to `limit` entries; empty array if none.
 */
export async function listRunnerLogFiles(limit: number = 50): Promise<LogFileInfo[]> {
  const count = Math.max(0, limit);

  try {
    const logsDir = configuration.logsDir;
    if (!existsSync(logsDir)) {
      return [];
    }

    // The path persisted by the runner always comes first. When it is all the
    // caller asked for, skip the scan: nothing prunes the logs directory, so
    // it can hold a very large number of files.
    const persisted = await readPersistedRunnerLog();
    if (persisted && count <= 1) {
      return [persisted].slice(0, count);
    }

    const logs = readdirSync(logsDir)
      .filter(file => file.endsWith('-runner.log'))
      .map(file => {
        const fullPath = join(logsDir, file);
        const stats = statSync(fullPath);
        return { file, path: fullPath, modified: stats.mtime } as LogFileInfo;
      })
      .sort((a, b) => b.modified.getTime() - a.modified.getTime());

    if (!persisted) {
      return logs.slice(0, count);
    }

    return [persisted, ...logs.filter(log => log.path !== persisted.path)].slice(0, count);
  } catch {
    return [];
  }
}

/**
 * The log file recorded in the runner state, or null if there is none on disk.
 */
async function readPersistedRunnerLog(): Promise<LogFileInfo | null> {
  try {
    const path = (await readRunnerState())?.runnerLogPath;
    if (!path || !existsSync(path)) {
      return null;
    }
    return { file: basename(path), path, modified: statSync(path).mtime };
  } catch {
    // Ignore errors reading runner state; fall back to directory listing
    return null;
  }
}

/**
 * Get the most recent runner log file, or null if none exist.
 */
export async function getLatestRunnerLog(): Promise<LogFileInfo | null> {
  const [latest] = await listRunnerLogFiles(1);
  return latest || null;
}
