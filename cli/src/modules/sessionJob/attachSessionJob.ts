/**
 * Heartbeat a session-attached job while watching an already-running PID.
 * Covers late attach when the process was started before `hapi job run`.
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { AttachedJobUpsert } from '@hapi/protocol'
import { getProcessStartMarker, probeProcessLiveness } from '@/utils/process'
import {
    SessionJobError,
    clearSessionJob,
    listSessionJobs,
    registrationFailureMayHavePersisted,
    resolveSessionJobClient,
    setSessionJob,
    updateSessionJob,
    type SessionJobClientOptions,
    type SessionJobResolvedClient
} from './sessionJob'
import { stampUntilProgress } from './jobProgressMode'
import { markTerminalWithRetry } from './runSessionJob'

const DEFAULT_HEARTBEAT_MS = 60_000
const DEFAULT_POLL_MS = 2_000
const DEFAULT_TERMINAL_HUB_DOWN_DEADLINE_MS = 10 * 60 * 1000

export type AttachSessionJobOptions = SessionJobClientOptions & {
    jobKey: string
    label: string
    pid: number
    heartbeatMs?: number
    pollMs?: number
    remaining?: number
    done?: number
    total?: number
    unit?: string
    detail?: string
    untilMs?: number
    startedAtMs?: number
    wakeOnTerminal?: boolean
    wakePrompt?: string
    /** Injected for tests. */
    setIntervalImpl?: typeof setInterval
    clearIntervalImpl?: typeof clearInterval
    sleepImpl?: (ms: number) => Promise<void>
    nowImpl?: () => number
    /**
     * Injected for tests — return true while the *same* process generation is alive.
     * Default uses platform start markers (Linux /proc, macOS `ps` lstart, Windows CIM).
     */
    isAliveImpl?: (pid: number, expectedStartMarker?: string) => boolean
    /** Capture start marker at attach (tests). */
    readStarttimeImpl?: (pid: number) => string | undefined
    /** Called after hub set succeeds (detach / observability). */
    onRegistered?: (info: { jobKey: string; runId: string; sessionId: string }) => void
}

/** Linux /proc/<pid>/stat starttime (field 22) + state (field 3). */
export function readLinuxPidStat(pid: number): { state: string; starttime: string } | undefined {
    try {
        const raw = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const closeParen = raw.lastIndexOf(')')
        if (closeParen < 0) return undefined
        const rest = raw.slice(closeParen + 2).split(' ')
        const state = rest[0]
        const starttime = rest[19]
        if (!state || !starttime) return undefined
        return { state, starttime }
    } catch {
        return undefined
    }
}

/** Prefer Linux /proc starttime; otherwise shared cross-platform start marker. */
export function readAttachStartMarker(pid: number): string | undefined {
    if (process.platform === 'linux') {
        return readLinuxPidStat(pid)?.starttime
    }
    return getProcessStartMarker(pid) ?? undefined
}

function defaultIsAlive(pid: number, expectedStartMarker?: string): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false
    }
    if (process.platform === 'linux') {
        const stat = readLinuxPidStat(pid)
        if (!stat) return false
        // Zombie: unreaped, work is done — stop heartbeating.
        if (stat.state === 'Z') return false
        if (expectedStartMarker !== undefined && stat.starttime !== expectedStartMarker) {
            // PID reused by a different process generation.
            return false
        }
        try {
            process.kill(pid, 0)
            return true
        } catch (error) {
            const err = error as NodeJS.ErrnoException
            // EPERM: process exists but we cannot signal it — still alive for attach.
            if (err.code === 'EPERM') {
                return true
            }
            return false
        }
    }

    // 'unknown' (Windows tasklist failed) is not proof of exit: fall through to
    // the start-marker check, and keep watching if that is unavailable too.
    if (probeProcessLiveness(pid) === 'exited') return false
    if (expectedStartMarker !== undefined) {
        const marker = getProcessStartMarker(pid)
        // Unavailable probe (ps/CIM timeout) is not proof of exit or reuse —
        // keep heartbeating while liveness still sees the process.
        if (marker === null) return true
        if (marker !== expectedStartMarker) return false
    }
    return true
}

export async function attachSessionJob(options: AttachSessionJobOptions): Promise<number> {
    if (!Number.isInteger(options.pid) || options.pid <= 0) {
        throw new SessionJobError('bad_args', '--pid must be a positive integer')
    }

    const readStarttime = options.readStarttimeImpl
        ?? ((pid: number) => readAttachStartMarker(pid))
    const isAlive = options.isAliveImpl
        ?? ((pid: number, start?: string) => defaultIsAlive(pid, start))
    const sleep = options.sleepImpl
        ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const now = options.nowImpl ?? Date.now

    if (!isAlive(options.pid)) {
        throw new SessionJobError(
            'bad_args',
            `pid ${options.pid} is not running — refuse attach to a dead process`
        )
    }

    // Require a start marker before register — an undefined marker disables
    // reuse detection for the whole attach. Retry briefly; fail closed if still
    // unavailable while the process is alive.
    let expectedStarttime = readStarttime(options.pid)
    if (expectedStarttime === undefined) {
        const probeDeadline = now() + 5_000
        while (expectedStarttime === undefined && now() < probeDeadline) {
            await sleep(200)
            if (!isAlive(options.pid)) {
                throw new SessionJobError(
                    'bad_args',
                    `pid ${options.pid} is not running — refuse attach to a dead process`
                )
            }
            expectedStarttime = readStarttime(options.pid)
        }
    }
    if (expectedStarttime === undefined) {
        throw new SessionJobError(
            'bad_args',
            `pid ${options.pid} is alive but its start identity is unavailable — `
            + 'refuse attach without PID-reuse protection'
        )
    }

    const runId = randomUUID()
    const body: AttachedJobUpsert = {
        label: options.label,
        status: 'running',
        runId,
        ...(options.done !== undefined ? { done: options.done } : {}),
        ...(options.total !== undefined ? { total: options.total } : {}),
        ...(options.remaining !== undefined ? { remaining: options.remaining } : {}),
        ...(options.unit !== undefined ? { unit: options.unit } : {}),
        ...(options.detail !== undefined ? { detail: options.detail } : {}),
        ...(options.startedAtMs !== undefined ? { startedAt: options.startedAtMs } : {}),
        ...(options.wakeOnTerminal !== undefined ? { wakeOnTerminal: options.wakeOnTerminal } : {}),
        ...(options.wakePrompt !== undefined ? { wakePrompt: options.wakePrompt } : {})
    }

    console.error(
        `[hapi job attach] starting key=${options.jobKey} pid=${options.pid} `
        + `(will heartbeat until the process exits)`
    )

    const resolved: SessionJobResolvedClient = await resolveSessionJobClient(options)
    const clientOpts = {
        sessionIdPrefix: options.sessionIdPrefix,
        resolved,
        accessToken: options.accessToken,
        apiUrl: options.apiUrl,
        http: options.http
    }

    // Install before list/PUT so Ctrl-C during an in-flight register can still
    // clear a generation the hub may have already committed.
    let interrupted = false
    const onInterrupt = () => {
        interrupted = true
    }
    process.on('SIGINT', onInterrupt)
    process.on('SIGTERM', onInterrupt)

    const clearOwnGeneration = async (reason: string): Promise<number> => {
        try {
            await clearSessionJob({
                ...clientOpts,
                jobKey: options.jobKey,
                expectedRunId: runId
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[hapi job attach] failed to clear job after interrupt: ${message}`)
            return 1
        }
        console.error(
            `[hapi job attach] interrupted (${reason}) — cleared key=${options.jobKey}; `
            + `pid ${options.pid} left running`
        )
        return 130
    }

    try {
        if (interrupted) {
            throw new SessionJobError('bad_args', 'attach interrupted before registration')
        }

        // List before the PUT reconcile block: a failed GET never reached the hub,
        // so do not burn the hub-down terminal retry budget on a phantom runId.
        const listed = await listSessionJobs(clientOpts)
        if (interrupted) {
            throw new SessionJobError('bad_args', 'attach interrupted before registration')
        }
        const prior = listed.jobs.find((job) => job.key === options.jobKey)
        // Hub may persist before the PUT response returns — keep client+runId so an
        // ambiguous failure can still fence-fail / clear the phantom running meter.
        try {
            await setSessionJob({
                ...clientOpts,
                jobKey: options.jobKey,
                body: { ...body, replaceFromRunId: prior?.runId ?? null }
            })
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[hapi job attach] registration response failed/ambiguous: ${message}`)
            if (interrupted) {
                if (registrationFailureMayHavePersisted(error)) {
                    return await clearOwnGeneration('during registration')
                }
                throw new SessionJobError('bad_args', 'attach interrupted during registration')
            }
            if (registrationFailureMayHavePersisted(error)) {
                try {
                    await markTerminalWithRetry({
                        clientOpts,
                        jobKey: options.jobKey,
                        status: 'failed',
                        expectedRunId: runId,
                        detail: `registration response lost or failed; reconciling generation: ${message}`,
                        sleep,
                        now,
                        hubDownDeadlineMs: DEFAULT_TERMINAL_HUB_DOWN_DEADLINE_MS,
                        shouldAbort: () => interrupted,
                    })
                } catch (terminalError) {
                    const terminalMessage = terminalError instanceof Error
                        ? terminalError.message
                        : String(terminalError)
                    console.error(`[hapi job attach] failed to reconcile phantom registration: ${terminalMessage}`)
                }
            }
            throw error instanceof Error ? error : new Error(message)
        }

        if (interrupted) {
            return await clearOwnGeneration('after registration')
        }

        console.error(
            `[hapi job attach] registered key=${options.jobKey} runId=${runId} `
            + `session=${resolved.sessionId}`
        )
        options.onRegistered?.({
            jobKey: options.jobKey,
            runId,
            sessionId: resolved.sessionId
        })

        const setIntervalFn = options.setIntervalImpl ?? setInterval
        const clearIntervalFn = options.clearIntervalImpl ?? clearInterval
        const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
        const pollMs = options.pollMs ?? DEFAULT_POLL_MS
        const untilWindowStartMs = options.startedAtMs ?? now()
        const untilMs = options.untilMs

        let loggedHeartbeatFailure = false
        let inflightHeartbeat: Promise<unknown> = Promise.resolve()
        const heartbeat = setIntervalFn(() => {
            const untilBody = untilMs !== undefined
                ? (() => {
                    const stamped = stampUntilProgress(untilMs, now(), untilWindowStartMs)
                    return {
                        remaining: stamped.remaining,
                        total: stamped.total,
                        unit: options.unit ?? stamped.unit
                    }
                })()
                : {}
            inflightHeartbeat = updateSessionJob({
                ...clientOpts,
                jobKey: options.jobKey,
                body: { expectedRunId: runId, ...untilBody }
            }).catch((error: unknown) => {
                if (!loggedHeartbeatFailure) {
                    loggedHeartbeatFailure = true
                    const message = error instanceof Error ? error.message : String(error)
                    console.error(`[hapi job attach] heartbeat failed (will keep trying): ${message}`)
                }
            })
        }, heartbeatMs)
        heartbeat.unref?.()

        try {
            while (!interrupted && isAlive(options.pid, expectedStarttime)) {
                await sleep(pollMs)
            }

            clearIntervalFn(heartbeat)
            await inflightHeartbeat.catch(() => undefined)

            if (interrupted) {
                return await clearOwnGeneration('while watching')
            }

            // Exit code of an unrelated process is not available without being the parent.
            // Say so on stderr only: a PATCH detail would overwrite the updater's last one.
            console.error(
                `[hapi job attach] pid ${options.pid} exited (exit code unknown — attach is not the parent)`
            )
            try {
                await markTerminalWithRetry({
                    clientOpts,
                    jobKey: options.jobKey,
                    status: 'completed',
                    expectedRunId: runId,
                    sleep,
                    now,
                    hubDownDeadlineMs: DEFAULT_TERMINAL_HUB_DOWN_DEADLINE_MS,
                    shouldAbort: () => interrupted,
                })
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                console.error(`[hapi job attach] failed to mark job completed: ${message}`)
                return 1
            }

            console.error(`[hapi job attach] finished key=${options.jobKey} pid=${options.pid}`)
            return 0
        } finally {
            clearIntervalFn(heartbeat)
        }
    } finally {
        process.off('SIGINT', onInterrupt)
        process.off('SIGTERM', onInterrupt)
    }
}
