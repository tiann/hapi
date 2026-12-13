/**
 * Design decisions:
 * - Logging should be done only through file for debugging, otherwise we might disturb the claude session when in interactive mode
 * - Use info for logs that are useful to the user - this is our UI
 * - File output location: ~/.handy/logs/<date time in local timezone>.log
 */

import chalk from 'chalk'
import { configuration } from '@/configuration'
import { appendFileSync, existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { appendFile, rename, stat, unlink } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { readRunnerState } from '@/persistence'

export const DEFAULT_LOG_FLUSH_INTERVAL_MS = 250
export const DEFAULT_LOG_FLUSH_THRESHOLD_BYTES = 16 * 1024
export const DEFAULT_LOG_MAX_FILE_BYTES = 20 * 1024 * 1024
export const DEFAULT_LOG_MAX_ROTATED_FILES = 2

export interface LoggerOptions {
  logFilePath?: string
  flushIntervalMs?: number
  flushThresholdBytes?: number
  maxFileBytes?: number
  maxRotatedFiles?: number
  /** Write synchronously on each call (defaults to true in test runtimes for deterministic assertions). */
  syncWrite?: boolean
  /** Register process exit/beforeExit sync-drain hooks (defaults to true when buffered async writing is enabled). */
  registerExitHandlers?: boolean
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

function pad3(value: number): string {
  if (value < 10) return `00${value}`
  if (value < 100) return `0${value}`
  return String(value)
}

/**
 * Consistent date/time formatting functions without per-call Intl allocations
 */
function createTimestampForFilename(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = pad2(date.getMonth() + 1)
  const day = pad2(date.getDate())
  const hours = pad2(date.getHours())
  const minutes = pad2(date.getMinutes())
  const seconds = pad2(date.getSeconds())
  return `${year}-${month}-${day}-${hours}-${minutes}-${seconds}-pid-${process.pid}`
}

export function createTimestampForLogEntry(date: Date = new Date()): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}.${pad3(date.getMilliseconds())}`
}

function getSessionLogPath(): string {
  const timestamp = createTimestampForFilename()
  const filename = configuration.isRunnerProcess ? `${timestamp}-runner.log` : `${timestamp}.log`
  return join(configuration.logsDir, filename)
}

function safeFormatArg(arg: unknown): string {
  if (typeof arg === 'string') return arg
  try {
    return JSON.stringify(arg)
  } catch {
    return String(arg)
  }
}

function isTestRuntime(): boolean {
  return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test')
}

export class Logger {
  public readonly logFilePath: string
  private dangerouslyUnencryptedServerLoggingUrl: string | undefined
  private readonly flushIntervalMs: number
  private readonly flushThresholdBytes: number
  private readonly maxFileBytes: number
  private readonly maxRotatedFiles: number
  private readonly syncWrite: boolean

  private buffer: string[] = []
  private bufferedBytes = 0
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushingPromise: Promise<void> | null = null
  private currentFileBytes: number | null = null
  private readonly exitHandler: (() => void) | null = null

  constructor(logFilePathOrOptions?: string | LoggerOptions) {
    const options: LoggerOptions = typeof logFilePathOrOptions === 'string'
      ? { logFilePath: logFilePathOrOptions }
      : (logFilePathOrOptions ?? {})

    this.logFilePath = options.logFilePath ?? getSessionLogPath()
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_LOG_FLUSH_INTERVAL_MS
    this.flushThresholdBytes = options.flushThresholdBytes ?? DEFAULT_LOG_FLUSH_THRESHOLD_BYTES
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_LOG_MAX_FILE_BYTES
    this.maxRotatedFiles = options.maxRotatedFiles ?? DEFAULT_LOG_MAX_ROTATED_FILES
    this.syncWrite = options.syncWrite ?? isTestRuntime()

    // Remote logging enabled only when explicitly set with API URL
    if (process.env.DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING
      && process.env.HAPI_API_URL) {
      this.dangerouslyUnencryptedServerLoggingUrl = process.env.HAPI_API_URL
      console.log(chalk.yellow('[REMOTE LOGGING] Sending logs to server for AI debugging'))
    }

    const shouldRegisterExit = options.registerExitHandlers ?? !this.syncWrite
    if (shouldRegisterExit) {
      this.exitHandler = () => {
        this.flushSync()
      }
      process.on('beforeExit', this.exitHandler)
      process.on('exit', this.exitHandler)
    }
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
      return
    }

    // Some of our messages are huge, but we still want to show them in the logs
    const truncateStrings = (obj: unknown): unknown => {
      if (typeof obj === 'string') {
        return obj.length > maxStringLength
          ? obj.substring(0, maxStringLength) + '... [truncated for logs]'
          : obj
      }

      if (Array.isArray(obj)) {
        const truncatedArray = obj.slice(0, maxArrayLength).map(item => truncateStrings(item))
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
    this.debug(message, ...args)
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

  /**
   * Flush all buffered log lines asynchronously to disk.
   */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.flushingPromise) {
      await this.flushingPromise
    }
    if (this.buffer.length > 0) {
      await this.flushAsync()
    }
  }

  /**
   * Synchronously drain all buffered log lines to disk (used on process exit/beforeExit).
   */
  flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (this.buffer.length === 0) {
      return
    }
    const chunk = this.buffer.join('')
    const chunkBytes = this.bufferedBytes
    this.buffer = []
    this.bufferedBytes = 0
    this.writeChunkSync(chunk, chunkBytes)
  }

  /**
   * Release timers and process exit listeners after synchronously draining buffered logs.
   */
  dispose(): void {
    this.flushSync()
    if (this.exitHandler) {
      process.removeListener('beforeExit', this.exitHandler)
      process.removeListener('exit', this.exitHandler)
    }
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
    } catch {
      // Silently fail to avoid disrupting the session
    }
  }

  private ensureCurrentFileBytesSync(): number {
    if (this.currentFileBytes !== null) {
      return this.currentFileBytes
    }
    try {
      this.currentFileBytes = statSync(this.logFilePath).size
    } catch {
      this.currentFileBytes = 0
    }
    return this.currentFileBytes
  }

  private async ensureCurrentFileBytesAsync(): Promise<number> {
    if (this.currentFileBytes !== null) {
      return this.currentFileBytes
    }
    try {
      this.currentFileBytes = (await stat(this.logFilePath)).size
    } catch {
      this.currentFileBytes = 0
    }
    return this.currentFileBytes
  }

  private rotateIfNeededSync(incomingBytes: number): void {
    if (this.maxFileBytes <= 0) return
    const currentSize = this.ensureCurrentFileBytesSync()
    if (currentSize <= 0 || currentSize + incomingBytes <= this.maxFileBytes) {
      return
    }
    try {
      if (this.maxRotatedFiles <= 0) {
        if (existsSync(this.logFilePath)) {
          unlinkSync(this.logFilePath)
        }
      } else {
        for (let i = this.maxRotatedFiles; i >= 1; i -= 1) {
          const src = i === 1 ? this.logFilePath : `${this.logFilePath}.${i - 1}`
          const dst = `${this.logFilePath}.${i}`
          if (i === this.maxRotatedFiles && existsSync(dst)) {
            unlinkSync(dst)
          }
          if (existsSync(src)) {
            renameSync(src, dst)
          }
        }
      }
      this.currentFileBytes = 0
    } catch {
      // Best-effort rotation; continue appending rather than crashing the CLI
    }
  }

  private async rotateIfNeededAsync(incomingBytes: number): Promise<void> {
    if (this.maxFileBytes <= 0) return
    const currentSize = await this.ensureCurrentFileBytesAsync()
    if (currentSize <= 0 || currentSize + incomingBytes <= this.maxFileBytes) {
      return
    }
    try {
      if (this.maxRotatedFiles <= 0) {
        await unlink(this.logFilePath).catch(() => undefined)
      } else {
        for (let i = this.maxRotatedFiles; i >= 1; i -= 1) {
          const src = i === 1 ? this.logFilePath : `${this.logFilePath}.${i - 1}`
          const dst = `${this.logFilePath}.${i}`
          if (i === this.maxRotatedFiles) {
            await unlink(dst).catch(() => undefined)
          }
          await rename(src, dst).catch(() => undefined)
        }
      }
      this.currentFileBytes = 0
    } catch {
      // Best-effort rotation; continue appending rather than crashing the CLI
    }
  }

  private writeChunkSync(chunk: string, chunkBytes: number): void {
    try {
      this.rotateIfNeededSync(chunkBytes)
      appendFileSync(this.logFilePath, chunk)
      this.currentFileBytes = (this.currentFileBytes ?? 0) + chunkBytes
    } catch (appendError) {
      if (process.env.DEBUG) {
        console.error('[DEV MODE ONLY THROWING] Failed to append to log file:', appendError)
        throw appendError
      }
      // In production, fail silently to avoid disturbing Claude session
    }
  }

  private flushAsync(): Promise<void> {
    if (this.flushingPromise) {
      return this.flushingPromise
    }
    const run = (async () => {
      while (this.buffer.length > 0) {
        const chunk = this.buffer.join('')
        const chunkBytes = this.bufferedBytes
        this.buffer = []
        this.bufferedBytes = 0
        try {
          await this.rotateIfNeededAsync(chunkBytes)
          await appendFile(this.logFilePath, chunk)
          this.currentFileBytes = (this.currentFileBytes ?? 0) + chunkBytes
        } catch (appendError) {
          if (process.env.DEBUG) {
            console.error('[DEV MODE] Failed to append to log file:', appendError)
          }
          // In production, fail silently to avoid disturbing Claude session
        }
      }
    })().finally(() => {
      if (this.flushingPromise === run) {
        this.flushingPromise = null
      }
    })
    this.flushingPromise = run
    return run
  }

  private scheduleAsyncFlush(): void {
    if (this.bufferedBytes >= this.flushThresholdBytes) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer)
        this.flushTimer = null
      }
      void this.flushAsync()
      return
    }
    if (this.flushTimer !== null) {
      return
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.flushAsync()
    }, this.flushIntervalMs)
    this.flushTimer.unref?.()
  }

  private logToFile(prefix: string, message: string, ...args: unknown[]): void {
    const formattedArgs = args.length > 0 ? ` ${args.map(safeFormatArg).join(' ')}` : ''
    const logLine = `${prefix} ${message}${formattedArgs}\n`

    // Send to remote server if configured
    if (this.dangerouslyUnencryptedServerLoggingUrl) {
      const level = prefix.startsWith('[') && prefix.endsWith(']') ? 'debug' : 'info'
      // Fire and forget, with explicit .catch to prevent unhandled rejection
      this.sendToRemoteServer(level, message, ...args).catch(() => {
        // Silently ignore remote logging errors to prevent loops
      })
    }

    const lineBytes = Buffer.byteLength(logLine, 'utf8')
    if (this.syncWrite) {
      this.writeChunkSync(logLine, lineBytes)
      return
    }

    this.buffer.push(logLine)
    this.bufferedBytes += lineBytes
    this.scheduleAsyncFlush()
  }
}

// Will be initialized immediately on startup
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
 * List runner log files in descending modification time order.
 * Returns up to `limit` entries; empty array if none.
 */
export async function listRunnerLogFiles(limit: number = 50): Promise<LogFileInfo[]> {
  try {
    const logsDir = configuration.logsDir;
    if (!existsSync(logsDir)) {
      return [];
    }

    const logs = readdirSync(logsDir)
      .filter(file => file.endsWith('-runner.log'))
      .map(file => {
        const fullPath = join(logsDir, file);
        const stats = statSync(fullPath);
        return { file, path: fullPath, modified: stats.mtime } as LogFileInfo;
      })
      .sort((a, b) => b.modified.getTime() - a.modified.getTime());

    // Prefer the path persisted by the runner if present (return 0th element if present)
    try {
      const state = await readRunnerState();

      if (!state) {
        return logs;
      }

      if (state.runnerLogPath && existsSync(state.runnerLogPath)) {
        const stats = statSync(state.runnerLogPath);
        const persisted: LogFileInfo = {
          file: basename(state.runnerLogPath),
          path: state.runnerLogPath,
          modified: stats.mtime
        };
        const idx = logs.findIndex(l => l.path === persisted.path);
        if (idx >= 0) {
          const [found] = logs.splice(idx, 1);
          logs.unshift(found);
        } else {
          logs.unshift(persisted);
        }
      }
    } catch {
      // Ignore errors reading runner state; fall back to directory listing
    }

    return logs.slice(0, Math.max(0, limit));
  } catch {
    return [];
  }
}

/**
 * Get the most recent runner log file, or null if none exist.
 */
export async function getLatestRunnerLog(): Promise<LogFileInfo | null> {
  const [latest] = await listRunnerLogFiles(1);
  return latest || null;
}
