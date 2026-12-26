/**
 * Minimal persistence functions for HAPI CLI
 * 
 * Handles settings, encryption key, and runner state storage in ~/.hapi/ (or HAPI_HOME override)
 */

import { FileHandle } from 'node:fs/promises'
import { readFile, writeFile, mkdir, open, unlink, rename, chmod } from 'node:fs/promises'
import { existsSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs'
import { withSettingsFileLock } from '@hapi/protocol/settingsFileLock'
import { configuration } from '@/configuration'
import { classifyRunnerOwnership, type RunnerOwnerRecord } from '@/runner/runnerOwnership'
import { getProcessStartMarker } from '@/utils/process';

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
  /** See RunnerOwnerRecord: tells this runner apart from a later process with the same PID. */
  processStartMarker?: string;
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
 * Clean up runner state file. The lock is left alone: a new runner may already
 * hold it without having written its state yet.
 */
export async function clearRunnerState(): Promise<void> {
  if (existsSync(configuration.runnerStateFile)) {
    await unlink(configuration.runnerStateFile);
  }
}

/** Returns null for a lock without an owner, e.g. one truncated by a power loss. */
function parseRunnerLock(raw: string): RunnerOwnerRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    // Runners before the JSON format wrote only their PID.
    const record = typeof parsed === 'number' ? { pid: parsed } : parsed as Partial<RunnerOwnerRecord> | null;
    if (!record || typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
      return null;
    }
    return {
      pid: record.pid,
      processStartMarker: typeof record.processStartMarker === 'string' ? record.processStartMarker : undefined,
    };
  } catch {
    return null;
  }
}

function readRunnerLock(): string | null {
  try {
    return readFileSync(configuration.runnerLockFile, 'utf-8');
  } catch (error: any) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Create the lock, replacing `staleLock` if it is still the file's content.
 * Every lock creation and removal runs under the same cross-process guard, so
 * the content cannot change between the comparison and the replacement.
 */
async function createRunnerLock(content: string, staleLock: string | null): Promise<FileHandle | null> {
  return withSettingsFileLock(configuration.runnerLockFile, async () => {
    const currentLock = readRunnerLock();
    if (currentLock !== staleLock) return null;
    if (currentLock !== null) unlinkSync(configuration.runnerLockFile);

    const fileHandle = await open(configuration.runnerLockFile, 'wx');
    try {
      await fileHandle.writeFile(content);
      return fileHandle;
    } catch (error) {
      await fileHandle.close().catch(() => {});
      unlinkSync(configuration.runnerLockFile);
      throw error;
    }
  });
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
  const ownRecord: RunnerOwnerRecord = {
    pid: process.pid,
    processStartMarker: getProcessStartMarker(process.pid) ?? undefined,
  };
  const content = JSON.stringify(ownRecord);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Classify outside the guard: process probes can outlast its lease.
      const existingLock = readRunnerLock();
      const existingOwner = existingLock === null ? null : parseRunnerLock(existingLock);
      if (existingOwner === null || classifyRunnerOwnership(existingOwner) === 'stale') {
        const fileHandle = await createRunnerLock(content, existingLock);
        if (fileHandle) return fileHandle;
      }
    } catch {
      // The lock or its guard is unavailable. Retry, and never assume ownership.
    }

    if (attempt < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, attempt * delayIncrementMs));
    }
  }
  return null;
}

/**
 * Release runner lock by closing handle and deleting the lock file if it is still ours
 */
export async function releaseRunnerLock(lockHandle: FileHandle): Promise<void> {
  try {
    await lockHandle.close();
  } catch { }

  try {
    await withSettingsFileLock(configuration.runnerLockFile, async () => {
      const currentLock = readRunnerLock();
      if (currentLock !== null && parseRunnerLock(currentLock)?.pid === process.pid) {
        unlinkSync(configuration.runnerLockFile);
      }
    });
  } catch { }
}
