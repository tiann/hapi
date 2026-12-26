import { getHapiRunnerProcessIdentity, getProcessStartMarker, getSystemBootId, probeProcessLiveness, readLinuxPidStat } from '@/utils/process'
import { monotonicTimeMs } from '@/utils/time'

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

type GenerationMatch = 'same' | 'same-ticks' | 'different' | 'unknown'

function compareGeneration(record: RunnerOwnerRecord, probeTimeoutMs?: number): GenerationMatch {
    const recorded = record.processGeneration
    const current = recorded ? getProcessGeneration(record.pid, probeTimeoutMs) : null
    if (!recorded || current === null) return 'unknown'

    // A sandbox, e.g. systemd ProcSubset=pid, can hide the boot ID from one or
    // both sides. Different start ticks still prove a different process.
    const bootIdMissing = current.startsWith(':') || recorded.startsWith(':')
    const sameTicks = current.split(':').at(-1) === recorded.split(':').at(-1)
    if (bootIdMissing && sameTicks) return 'same-ticks'
    return current === recorded ? 'same' : 'different'
}

export function classifyRunnerOwnership(record: RunnerOwnerRecord): RunnerOwnership {
    // A runner never classifies its own record while holding the lock, so our
    // PID here was left behind by an earlier process (common in containers).
    if (record.pid === process.pid) return 'stale'

    const generation = compareGeneration(record)
    if (generation === 'same') return 'owner'
    if (generation === 'different') return 'stale'

    const identity = getHapiRunnerProcessIdentity(record.pid)
    if (identity === 'dead' || identity === 'foreign') return 'stale'
    return identity === 'runner' && generation === 'same-ticks' ? 'owner' : 'unknown'
}

const QUICK_PROBE_BUDGET_MS = 3_000

/**
 * Cheaper check before using a record's port. All process queries share one
 * budget because session startup has a deadline that slow Windows queries could
 * exceed. A record that cannot be checked in time is not reported as stale.
 */
export function isRunnerRecordStale(record: RunnerOwnerRecord): boolean {
    const deadline = monotonicTimeMs() + QUICK_PROBE_BUDGET_MS
    const generation = compareGeneration(record, QUICK_PROBE_BUDGET_MS)
    if (generation !== 'unknown') return generation === 'different'

    const remainingMs = Math.floor(deadline - monotonicTimeMs())
    return remainingMs > 0 && probeProcessLiveness(record.pid, remainingMs) === 'exited'
}
