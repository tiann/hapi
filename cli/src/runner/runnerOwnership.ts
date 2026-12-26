import { getHapiRunnerProcessIdentity, getProcessStartMarker, getSystemBootId, isProcessAlive, readLinuxPidStat } from '@/utils/process'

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

function getProcessGeneration(pid: number, probeTimeoutMs?: number): string | null {
    if (process.platform !== 'linux') return getProcessStartMarker(pid, probeTimeoutMs)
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

function compareGeneration(record: RunnerOwnerRecord, probeTimeoutMs?: number): RunnerOwnership {
    const recorded = record.processGeneration
    const current = recorded ? getProcessGeneration(record.pid, probeTimeoutMs) : null
    if (!recorded || current === null) return 'unknown'
    if (current === recorded) return 'owner'

    // A sandbox can hide the boot ID from one side. Different start ticks still
    // prove a different process; equal ticks without both boot IDs prove nothing.
    const bootIdMissing = current.startsWith(':') || recorded.startsWith(':')
    const sameStartTicks = current.split(':').at(-1) === recorded.split(':').at(-1)
    return bootIdMissing && sameStartTicks ? 'unknown' : 'stale'
}

export function classifyRunnerOwnership(record: RunnerOwnerRecord): RunnerOwnership {
    // A runner never classifies its own record while holding the lock, so our
    // PID here was left behind by an earlier process (common in containers).
    if (record.pid === process.pid) return 'stale'

    const ownership = compareGeneration(record)
    if (ownership !== 'unknown') return ownership

    // Only a process that cannot be a runner is conclusive now.
    const identity = getHapiRunnerProcessIdentity(record.pid)
    return identity === 'dead' || identity === 'foreign' ? 'stale' : 'unknown'
}

const QUICK_PROBE_TIMEOUT_MS = 3_000

/**
 * Cheaper check before using a record's port. Session startup has a deadline
 * that repeated slow Windows process queries could exceed.
 */
export function isRunnerRecordStale(record: RunnerOwnerRecord): boolean {
    const ownership = compareGeneration(record, QUICK_PROBE_TIMEOUT_MS)
    return ownership === 'unknown' ? !isProcessAlive(record.pid) : ownership === 'stale'
}
