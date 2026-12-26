import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { configuration } from '@/configuration'
import { getHapiRunnerProcessIdentity, getProcessHapiHome, getProcessStartMarker } from '@/utils/process'

/** Identity persisted by a runner in its lock and state files. */
export interface RunnerOwnerRecord {
    pid: number
    /** Distinguishes process generations that reuse the same PID. */
    processStartMarker?: string
}

/**
 * - `owner`: the live process is the runner that owns this HAPI_HOME.
 * - `stale`: the recorded runner is gone; its PID is dead or belongs to another process.
 * - `unknown`: ownership cannot be established. Never signal the process or take its lock.
 */
export type RunnerOwnership = 'owner' | 'stale' | 'unknown'

function canonicalPath(path: string): string {
    try {
        return realpathSync.native(path)
    } catch {
        return resolve(path)
    }
}

export function classifyRunnerOwnership(record: RunnerOwnerRecord): RunnerOwnership {
    // A runner never classifies its own record while holding the lock, so our
    // PID here was left behind by an earlier process (common in containers).
    if (record.pid === process.pid) return 'stale'

    // Linux derives `ps lstart` from the wall clock, so a clock adjustment can
    // change a live process's marker. Its HAPI_HOME is readable there instead.
    const usesStartMarker = process.platform !== 'linux'
    const currentMarker = usesStartMarker && record.processStartMarker
        ? getProcessStartMarker(record.pid)
        : null
    if (currentMarker !== null && currentMarker !== record.processStartMarker) return 'stale'

    const identity = getHapiRunnerProcessIdentity(record.pid)
    if (identity === 'dead' || identity === 'foreign') return 'stale'
    if (identity === 'unknown') return 'unknown'

    if (usesStartMarker) return currentMarker !== null ? 'owner' : 'unknown'

    const runnerHome = getProcessHapiHome(record.pid)
    if (runnerHome === null) return 'unknown'
    return canonicalPath(runnerHome) === canonicalPath(configuration.happyHomeDir) ? 'owner' : 'stale'
}
