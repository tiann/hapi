/**
 * Minimal persistence functions for HAPI CLI
 * 
 * Handles settings, encryption key, and runner state storage in ~/.hapi/ (or HAPI_HOME override)
 */

import { FileHandle } from 'node:fs/promises'
import { readFile, writeFile, mkdir, open, unlink, rename, chmod } from 'node:fs/promises'
import { existsSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { withSettingsFileLock } from '@hapi/protocol/settingsFileLock'
import { configuration } from '@/configuration'
import { getHapiRunnerProcessIdentity, getProcessHapiHome, getProcessStartMarker } from '@/utils/process';

interface Settings {
  // This ID is used as the actual database ID on the server
  // All machine operations use this ID
  machineId?: string
  machineIdConfirmedByServer?: boolean
  runnerAutoStartWhenRunningHappy?: boolean
  cliApiToken?: string
  // API URL for server connections (priority: env HAPI_API_URL > this > default)
  apiUrl?: string
  // Extra headers for CLI -> hub requests (priority: env HAPI_EXTRA_HEADERS_JSON > this)
  extraHeaders?: unknown
  // Legacy field name (for migration, read-only)
  serverUrl?: string
}

const defaultSettings: Settings = {}

/**
 * Runner state persisted locally (different from API RunnerState)
 * This is written to disk by the runner to track its local process state
 */
export interface RunnerLocallyPersistedState {
  sharedCodexRuntime?: boolean;
  pid: number;
  httpPort: number;
  startTime: string;
  startedWithCliVersion: string;
  startedWithCliMtimeMs?: number;
  startedWithApiUrl?: string;
  startedWithMachineId?: string;
  startedWithCliApiTokenHash?: string;
  // SHA-256 of canonicalized extra headers. Raw header values must never be persisted here.
  startedWithExtraHeadersHash?: string;
  /**
   * Original process.argv.slice(2) of the runner process at start time, e.g.
   * ['runner', 'start-sync', '--workspace-root', '/home/user/code'].
   * Used by the self-restart handoff so the replacement runner inherits the
   * same workspace-root / flag configuration instead of starting with defaults.
   */
  startedWithArgv?: string[];
  lastHeartbeat?: string;
  runnerLogPath?: string;
  /**
   * Snapshot of HAPI_DISABLE_VERSION_HANDOFF=1 at the time this runner
   * started. Lets a later `hapi runner start` invocation (from a shell where
   * the env var is NOT set, e.g. operator's interactive terminal vs a
   * systemd service that owns supervision) honour the running runner's
   * opt-out instead of treating mtime drift as a reason to kill it.
   *
   * Codex review #814 [Major]: env-only check in controlClient meant the
   * supervised use case (env set on service only) would still trigger a
   * mid-rebuild stop. Persisting this fixes that.
   */
  startedWithVersionHandoffDisabled?: boolean;
}

export async function readSettings(): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }

  try {
    const content = await readFile(configuration.settingsFile, 'utf8')
    return JSON.parse(content)
  } catch {
    return { ...defaultSettings }
  }
}

/** Strict read for locked updates — never treat corrupt/unreadable files as empty. */
async function readSettingsForUpdate(): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }
  const content = await readFile(configuration.settingsFile, 'utf8')
  const parsed: unknown = JSON.parse(content)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid settings file: ${configuration.settingsFile}`)
  }
  return parsed as Settings
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true, mode: 0o700 })
  }
  await chmod(configuration.happyHomeDir, 0o700).catch(() => {})

  await withSettingsFileLock(configuration.settingsFile, async () => {
    const tmpFile = configuration.settingsFile + '.tmp'
    await writeFile(tmpFile, JSON.stringify(settings, null, 2), { mode: 0o600 })
    await chmod(tmpFile, 0o600).catch(() => {})
    await rename(tmpFile, configuration.settingsFile)
    await chmod(configuration.settingsFile, 0o600).catch(() => {})
  })
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>
): Promise<Settings> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true, mode: 0o700 })
  }
  await chmod(configuration.happyHomeDir, 0o700).catch(() => {})

  return withSettingsFileLock(configuration.settingsFile, async () => {
    const current = await readSettingsForUpdate()
    const updated = await updater(current)
    const tmpFile = configuration.settingsFile + '.tmp'
    await writeFile(tmpFile, JSON.stringify(updated, null, 2), { mode: 0o600 })
    await chmod(tmpFile, 0o600).catch(() => {})
    await rename(tmpFile, configuration.settingsFile)
    await chmod(configuration.settingsFile, 0o600).catch(() => {})
    return updated
  })
}

//
// Authentication
//

export async function writeCredentialsDataKey(credentials: { publicKey: Uint8Array, machineKey: Uint8Array, token: string }): Promise<void> {
  if (!existsSync(configuration.happyHomeDir)) {
    await mkdir(configuration.happyHomeDir, { recursive: true })
  }
  await writeFile(configuration.privateKeyFile, JSON.stringify({
    encryption: { publicKey: Buffer.from(credentials.publicKey).toString('base64'), machineKey: Buffer.from(credentials.machineKey).toString('base64') },
    token: credentials.token
  }, null, 2));
}

export async function clearCredentials(): Promise<void> {
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined
  }));
}

/**
 * Read runner state from local file
 */
export async function readRunnerState(): Promise<RunnerLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.runnerStateFile)) {
      return null;
    }
    const content = await readFile(configuration.runnerStateFile, 'utf-8');
    return JSON.parse(content) as RunnerLocallyPersistedState;
  } catch (error) {
    // State corrupted somehow :(
    console.error(`[PERSISTENCE] Runner state file corrupted: ${configuration.runnerStateFile}`, error);
    return null;
  }
}

/**
 * Write runner state to local file (synchronously for atomic operation)
 */
export function writeRunnerState(state: RunnerLocallyPersistedState): void {
  writeFileSync(configuration.runnerStateFile, JSON.stringify(state, null, 2), 'utf-8');
}

/**
 * Clean up runner state file and lock file
 */
export async function clearRunnerState(): Promise<void> {
  if (existsSync(configuration.runnerStateFile)) {
    await unlink(configuration.runnerStateFile);
  }
  // Also clean up lock file if it exists (for stale cleanup)
  if (existsSync(configuration.runnerLockFile)) {
    try {
      await unlink(configuration.runnerLockFile);
    } catch {
      // Lock file might be held by running runner, ignore error
    }
  }
}

interface LegacyRunnerLock {
  format: 'legacy'
  pid: number
  raw: string
}

interface MetadataRunnerLock {
  format: 'metadata'
  pid: number
  startMarker?: string
  hapiHome?: string
  raw: string
}

interface UnknownRunnerLock {
  format: 'unknown'
  raw: string
}

type ParsedRunnerLock = LegacyRunnerLock | MetadataRunnerLock | UnknownRunnerLock
type LockHolderStatus = 'same-home-runner' | 'stale' | 'unknown'

function parseRunnerLock(raw: string): ParsedRunnerLock {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed);
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { format: 'legacy', pid, raw };
    }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = parsed as Record<string, unknown>;
      if (
        value.version === 1
        && typeof value.pid === 'number'
        && Number.isSafeInteger(value.pid)
        && value.pid > 0
      ) {
        return {
          format: 'metadata',
          pid: value.pid,
          startMarker: typeof value.startMarker === 'string' && value.startMarker.length > 0
            ? value.startMarker
            : undefined,
          hapiHome: typeof value.hapiHome === 'string' && value.hapiHome.length > 0
            ? value.hapiHome
            : undefined,
          raw,
        };
      }
    }
  } catch {
    // Fall through to unknown.
  }
  return { format: 'unknown', raw };
}

function serializeRunnerLock(): string {
  const metadata: Record<string, unknown> = {
    version: 1,
    pid: process.pid,
    hapiHome: resolvePath(configuration.happyHomeDir),
  };
  const startMarker = getProcessStartMarker(process.pid);
  if (startMarker) {
    metadata.startMarker = startMarker;
  }
  return JSON.stringify(metadata);
}

function normalizeHapiHomeDir(homeDir: string): string {
  const normalized = resolvePath(homeDir);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSameHapiHome(candidate: string | undefined, expected: string): boolean {
  if (!candidate) return false;
  return normalizeHapiHomeDir(candidate) === normalizeHapiHomeDir(expected);
}

function classifyLockHolder(lock: ParsedRunnerLock, expectedHome: string): LockHolderStatus {
  if (lock.format === 'unknown') {
    return 'unknown';
  }

  // A start-marker mismatch proves the PID was reused by a different process
  // generation. A failed probe is not proof, so keep checking identity.
  if (lock.format === 'metadata' && lock.startMarker) {
    const currentMarker = getProcessStartMarker(lock.pid);
    if (currentMarker !== null && currentMarker !== lock.startMarker) {
      return 'stale';
    }
  }

  const identity = getHapiRunnerProcessIdentity(lock.pid);
  if (identity === 'dead' || identity === 'foreign') {
    return 'stale';
  }
  if (identity === 'unknown') {
    return 'unknown';
  }

  if (lock.format === 'metadata' && lock.hapiHome) {
    return isSameHapiHome(lock.hapiHome, expectedHome) ? 'same-home-runner' : 'stale';
  }

  const holderHome = getProcessHapiHome(lock.pid);
  if (holderHome === null) {
    return 'unknown';
  }
  return isSameHapiHome(holderHome, expectedHome) ? 'same-home-runner' : 'stale';
}

function removeLockIfUnchanged(lockFile: string, expectedRaw: string): boolean {
  try {
    if (readFileSync(lockFile, 'utf-8') !== expectedRaw) {
      return false;
    }
    unlinkSync(lockFile);
    return true;
  } catch (error: any) {
    return error?.code === 'ENOENT';
  }
}

/**
 * Acquire an exclusive lock file for the runner.
 * The lock file proves the runner is running and prevents multiple instances.
 * Returns the file handle to hold for the runner's lifetime, or null if locked.
 */
export async function acquireRunnerLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200
): Promise<FileHandle | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // 'wx' ensures we only create if it doesn't exist (atomic lock acquisition)
      const fileHandle = await open(configuration.runnerLockFile, 'wx');
      try {
        await fileHandle.writeFile(serializeRunnerLock());
        return fileHandle;
      } catch (writeError) {
        await fileHandle.close().catch(() => {});
        try {
          unlinkSync(configuration.runnerLockFile);
        } catch {
          // Ignore cleanup failure and surface the write error.
        }
        throw writeError;
      }
    } catch (error: any) {
      if (error.code === 'EEXIST') {
        try {
          const raw = readFileSync(configuration.runnerLockFile, 'utf-8');
          const lock = parseRunnerLock(raw);
          if (classifyLockHolder(lock, configuration.happyHomeDir) === 'stale') {
            if (removeLockIfUnchanged(configuration.runnerLockFile, raw)) {
              continue; // Retry acquisition
            }
          }
        } catch {
          // Lock content could not be read while another process holds or
          // replaces it. Treat as held so a concurrent starter is never doubled.
        }
      }

      if (attempt === maxAttempts) {
        return null;
      }
      const delayMs = attempt * delayIncrementMs;
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  return null;
}

/**
 * Release runner lock by closing handle and deleting lock file
 */
export async function releaseRunnerLock(lockHandle: FileHandle): Promise<void> {
  try {
    await lockHandle.close();
  } catch { }

  try {
    if (existsSync(configuration.runnerLockFile)) {
      unlinkSync(configuration.runnerLockFile);
    }
  } catch { }
}
