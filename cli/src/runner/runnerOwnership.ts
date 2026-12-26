import { getHapiRunnerProcessIdentity, getProcessStartMarker, getSystemBootId, readLinuxPidStat } from '@/utils/process'

/** Identity persisted by a runner in its lock and state files. */
export interface RunnerOwnerRecord {
    pid: number
    /** Distinguishes processes that reuse the same PID. Absent in records of older versions. */
    processGeneration?: string
}

/**
 * - `owner`: the live process is the runner that wrote the record.
 * - `stale`: that runner is gone; its PID is dead or belongs to another process.
 * - `unknown`: ownership cannot be established. Never signal the process or take its lock.
 */
export type RunnerOwnership = 'owner' | 'stale' | 'unknown'

function getProcessGeneration(pid: number): string | null {
    if (process.platform !== 'linux') return getProcessStartMarker(pid)
    // `ps lstart` is derived from the wall clock on Linux, so it changes when the
    // clock is adjusted. Kernel start ticks do not, but they restart on every boot.
    const stat = readLinuxPidStat(pid)
    // A zombie keeps its start ticks but no longer runs.
    if (!stat || stat.state === 'Z') return null
    return `${getSystemBootId() ?? ''}:${stat.starttime}`
}

const OWN_GENERATION_ATTEMPTS = 3
let ownRecord: RunnerOwnerRecord | undefined

/**
 * The same record goes into the lock and every state write. Throws if this
 * process cannot be identified, because later commands could not recognize it.
 */
export function getOwnRunnerRecord(): RunnerOwnerRecord {
    for (let attempt = 0; !ownRecord && attempt < OWN_GENERATION_ATTEMPTS; attempt++) {
        const processGeneration = getProcessGeneration(process.pid)
        if (processGeneration) ownRecord = { pid: process.pid, processGeneration }
    }
    if (!ownRecord) throw new Error('Could not read the start time of this runner process')
    return ownRecord
}

export function classifyRunnerOwnership(record: RunnerOwnerRecord): RunnerOwnership {
    // A runner never classifies its own record while holding the lock, so our
    // PID here was left behind by an earlier process (common in containers).
    if (record.pid === process.pid) return 'stale'

    const currentGeneration = getProcessGeneration(record.pid)
    if (record.processGeneration && currentGeneration !== null) {
        return currentGeneration === record.processGeneration ? 'owner' : 'stale'
    }

    // Without both generations, only a process that cannot be a runner is conclusive.
    const identity = getHapiRunnerProcessIdentity(record.pid)
    return identity === 'dead' || identity === 'foreign' ? 'stale' : 'unknown'
}
