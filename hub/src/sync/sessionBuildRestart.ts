import { HARD_BUILD_WAIT_REASONS, isBuildRestartInProgress, isSessionBuildOutdated, type SessionBuildWaitReason } from '@hapi/protocol'
import type { Session, SessionBuildRestart, SessionBuildUpdate } from '@hapi/protocol/types'
import type { Machine } from './machineCache'

/**
 * Moves sessions onto their runner's build after an upgrade (tiann/hapi#2057).
 *
 * A restarted runner leaves the sessions it already started on the old binary.
 * Each of those is stopped and resumed under the same id once it has nothing
 * running, one at a time per machine id. `metadata.buildRestart` is written
 * before the stop and removed after the return, so a hub restart in between
 * still brings the session back, and a session the operator archived (which
 * never has it) is never started.
 */

/** A session has to be quiet this long; a turn often starts right after another ends. */
export const BUILD_RESTART_SETTLE_MS = 15_000
/** After a hub start, sessions get this long to reconnect and report what they are doing. */
const BOOT_GRACE_MS = 60_000
/** Sessions send one every ten seconds. */
const HEARTBEAT_WAIT_MS = 25_000
const STOP_RETRY_MS = 3_000
/** An old process usually needs about ten seconds to exit. */
const STOP_DEADLINE_MS = 3 * 60_000
const RETURN_WAIT_MS = 30_000
const POLL_MS = 250
/** While a runner is being replaced, a stop can still reach the old one, and the new one then refuses the start. */
const RUNNER_HANDOFF_MS = 10_000

export type SessionBuildRestartDeps = {
    getSessions: () => Session[]
    getSession: (sessionId: string) => Session | undefined
    getMachine: (machineId: string) => Machine | undefined
    /** Whether the machine's runner can be reached right now; `active` lags behind by up to 45 s. */
    runnerConnected: (machineId: string) => boolean
    /** Persist the record; null removes it. */
    writeRecord: (session: Session, record: SessionBuildRestart | null) => void
    /** There is no conversation to resume: it has to be started fresh. */
    neverStarted: (session: Session) => boolean
    publish: (sessionId: string, update: SessionBuildUpdate | null) => void
    /** Everything that says the session is in use, or could not be brought back. */
    waitReasons: (session: Session) => SessionBuildWaitReason[]
    /** False when the runner says that what the session would resume from is gone; `waitReasons` names it from then on. */
    canReturn: (session: Session) => Promise<boolean>
    /** False while a start that failed has left a process whose conversation is not confirmed. */
    resumeSettled: (session: Session) => boolean
    /** Run with every other lifecycle action on the session shut out; null when one is already running. */
    exclusive: (sessionId: string, run: () => Promise<RestartOutcome>) => Promise<RestartOutcome> | null
    /** Stop the session and return only once its process is confirmed gone. */
    stop: (sessionId: string) => Promise<void>
    start: (session: Session) => Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string; code: string }>
    automatic: boolean
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    log?: (message: string, detail: Record<string, unknown>) => void
}

/** `deferred`: the session was in use after all. `waiting`: its machine went away; the record stays. */
export type RestartOutcome =
    | { type: 'restarted'; sessionId: string }
    | { type: 'deferred' | 'waiting' | 'canceled' }
    | { type: 'failed'; error: string }

export type RequestRestartResult = 'started' | 'not-outdated' | 'machine-offline' | 'busy' | 'unsupported'

export class SessionBuildRestarter {
    /** By machine id: one session at a time. */
    private readonly running = new Map<string, { sessionId: string; done: Promise<RestartOutcome> }>()
    private readonly canceled = new Set<string>()
    private readonly heartbeatAt = new Map<string, number>()
    private readonly runners = new Map<string, { identity: string; since: number }>()
    private readonly startedAt: number
    private disposed = false

    constructor(private readonly deps: SessionBuildRestartDeps) {
        this.startedAt = this.now()
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private sleep(ms: number): Promise<void> {
        return this.deps.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms))
    }

    /** Leaves the records alone: the next hub process picks them up. */
    dispose(): void {
        this.disposed = true
    }

    noteHeartbeat(sessionId: string): void {
        this.heartbeatAt.set(sessionId, this.now())
    }

    forgetSession(sessionId: string): void {
        this.heartbeatAt.delete(sessionId)
    }

    isRunning(sessionId: string): boolean {
        return [...this.running.values()].some((entry) => entry.sessionId === sessionId)
    }

    /**
     * The operator took the session over (archive, delete): it must not come
     * back. Resolves once a restart already under way has stopped touching it.
     * A stop that is not confirmed yet stays on record, so that nothing starts a
     * second process next to that one; `clear` it once the process is gone.
     */
    async cancel(sessionId: string): Promise<void> {
        const entry = [...this.running.values()].find((candidate) => candidate.sessionId === sessionId)
        if (entry) this.canceled.add(sessionId)
        try {
            await entry?.done
            const session = this.deps.getSession(sessionId)
            const record = session?.metadata?.buildRestart
            if (!session || !record) return
            this.deps.writeRecord(session, this.mayHaveProcess(record)
                ? { ...record, state: 'failed', stopRequested: true, error: record.error ?? 'Canceled before its process was confirmed gone' }
                : null)
        } finally {
            this.canceled.delete(sessionId)
        }
    }

    /** The operator's own stop confirmed that the process is gone. */
    clear(sessionId: string): void {
        const session = this.deps.getSession(sessionId)
        if (session?.metadata?.buildRestart) this.save(session, null)
    }

    /** One pass over all sessions: publish what each waits for, and start what can be started. */
    tick(): void {
        if (this.disposed) return
        const sessions = this.deps.getSessions()
        const failedMachines = new Set<string>()
        for (const session of sessions) {
            const machineId = this.machineIdOf(session)
            if (session.metadata?.buildRestart?.state !== 'failed' || !machineId) continue
            // Brought back by hand since.
            if (session.active && this.outdated(session) === false && !this.maybeEnding(session) && this.deps.resumeSettled(session)) this.save(session, null)
            else failedMachines.add(machineId)
        }

        const settledMachines = new Set(sessions.flatMap((session) => session.metadata?.machineId ?? [])
            .filter((machineId) => this.runnerSettled(machineId)))
        const booting = this.now() - this.startedAt < BOOT_GRACE_MS
        // A session that is already down comes before one that still works.
        const ordered = [...sessions].sort((a, b) =>
            Number(isBuildRestartInProgress(b.metadata)) - Number(isBuildRestartInProgress(a.metadata)))
        for (const session of ordered) {
            const metadata = this.deps.getSession(session.id)?.metadata
            const machineId = this.machineIdOf(session)
            const record = metadata?.buildRestart
            if (!machineId) {
                this.deps.publish(session.id, null)
                continue
            }
            if (isBuildRestartInProgress(metadata)) {
                this.deps.publish(session.id, { state: 'restarting', waitingFor: [] })
                if (!booting && settledMachines.has(machineId) && !this.running.has(machineId) && this.deps.getMachine(machineId)?.active) {
                    this.launch(session, machineId, record?.force === true)
                }
                continue
            }
            if (record?.state === 'failed') {
                this.deps.publish(session.id, { state: 'failed', waitingFor: [], ...(record.error ? { error: record.error } : {}) })
                continue
            }
            if (!session.active || !this.eligible(session) || !this.outdated(session)) {
                this.deps.publish(session.id, null)
                continue
            }
            const waitingFor = this.deps.waitReasons(session)
            if (booting || !settledMachines.has(machineId) || waitingFor.length > 0) {
                this.deps.publish(session.id, { state: 'pending', waitingFor: waitingFor.length > 0 ? waitingFor : ['settling'] })
                continue
            }
            const blocked: SessionBuildWaitReason | null = !this.deps.automatic ? 'automatic-off'
                : failedMachines.has(machineId) ? 'other-failed'
                    : this.running.has(machineId) ? 'other-restarting'
                        : null
            if (blocked || !this.launch(session, machineId, false)) {
                this.deps.publish(session.id, { state: 'pending', waitingFor: [blocked ?? 'settling'] })
            }
        }
    }

    /** The operator asked for it now: running work in the session is stopped. */
    request(sessionId: string): RequestRestartResult {
        const session = this.deps.getSession(sessionId)
        const machineId = session && this.machineIdOf(session)
        if (!session || !machineId || !this.eligible(session)) return 'unsupported'
        if (!this.deps.getMachine(machineId)?.active || !this.deps.runnerConnected(machineId)) return 'machine-offline'
        if (this.isRunning(sessionId) || isBuildRestartInProgress(session.metadata)) return 'busy'
        if (session.metadata?.buildRestart?.state !== 'failed' && (!session.active || !this.outdated(session))) return 'not-outdated'
        if (this.deps.waitReasons(session).some((reason) => HARD_BUILD_WAIT_REASONS.includes(reason))) return 'unsupported'
        if (this.running.has(machineId) || !this.runnerSettled(machineId)) return 'busy'
        return this.launch(session, machineId, true) ? 'started' : 'busy'
    }

    /** Outside a restart nobody is there to catch a failed write; the next tick meets the old record again. */
    private save(session: Session, record: SessionBuildRestart | null): void {
        try {
            this.deps.writeRecord(session, record)
        } catch (error) {
            this.deps.log?.('[build-restart] could not save', { sessionId: session.id, error: String(error) })
        }
    }

    /** Undefined for a machine of another namespace: that runner is not this session's. */
    private machineIdOf(session: Session): string | undefined {
        const machineId = session.metadata?.machineId
        const machine = machineId ? this.deps.getMachine(machineId) : undefined
        return machine && machine.namespace !== session.namespace ? undefined : machineId
    }

    /**
     * Whether an ended restart may have left a process, old or new: a stop that was
     * asked for, or a start that failed, since that can also mean a late answer.
     */
    private mayHaveProcess(record: SessionBuildRestart | undefined): boolean {
        return record?.stopRequested === true || record?.state === 'starting'
    }

    /** Still the process that was told to stop, whatever build its runner has by now. */
    private maybeEnding(session: Session): boolean {
        const record = session.metadata?.buildRestart
        return record?.stopRequested === true && record.fromPid === session.metadata?.hostPid
    }

    private outdated(session: Session): boolean | null {
        const machineId = session.metadata?.machineId
        const machine = machineId ? this.deps.getMachine(machineId) : undefined
        return machine?.active ? isSessionBuildOutdated(session.metadata, machine.metadata) : null
    }

    /** False without a connected runner, and for a while after another runner process took over the machine. */
    private runnerSettled(machineId: string): boolean {
        const machine = this.deps.getMachine(machineId)
        if (!machine?.active || !this.deps.runnerConnected(machineId)) return false
        const runner = machine.runnerState as { pid?: number } | null
        const identity = `${machine.metadata?.startedCliMtimeMs}:${runner?.pid}`
        const seen = this.runners.get(machineId)
        if (seen?.identity !== identity) this.runners.set(machineId, { identity, since: seen ? this.now() : 0 })
        return this.now() - this.runners.get(machineId)!.since >= RUNNER_HANDOFF_MS
    }

    /** Terminal-started and PTY sessions belong to a person at a terminal. */
    private eligible(session: Session): boolean {
        const metadata = session.metadata
        return (metadata?.startedBy === 'runner' || metadata?.startedFromRunner === true)
            && (session.agentState as { startingMode?: string } | null)?.startingMode !== 'pty'
            && session.agentState?.controlledByUser !== true
    }

    private launch(session: Session, machineId: string, force: boolean): boolean {
        const done = this.deps.exclusive(session.id, () => this.restart(session.id, machineId, force))
        if (!done) return false
        const settled = done.catch((error): RestartOutcome => ({ type: 'failed', error: error instanceof Error ? error.message : String(error) }))
            .then((outcome) => {
                this.running.delete(machineId)
                if (this.disposed) return outcome
                if (outcome.type === 'failed') {
                    const current = this.deps.getSession(session.id)
                    if (current && !this.canceled.has(session.id)) {
                        const record = current.metadata?.buildRestart
                        const fromPid = record?.fromPid
                        this.save(current, {
                            ...this.record(current, false), state: 'failed', error: outcome.error,
                            ...(this.mayHaveProcess(record) ? { stopRequested: true as const, ...(fromPid !== undefined ? { fromPid } : {}) } : {})
                        })
                    }
                }
                this.deps.log?.('[build-restart] finished', { sessionId: session.id, machineId, ...outcome })
                if (outcome.type === 'restarted' || outcome.type === 'failed') this.tick()
                const current = this.deps.getSession(session.id)
                // The next tick tries again; until then say what it turned out to be doing.
                if (outcome.type === 'deferred' && current?.active) {
                    const waitingFor = this.deps.waitReasons(current)
                    this.deps.publish(session.id, { state: 'pending', waitingFor: waitingFor.length > 0 ? waitingFor : ['settling'] })
                } else if (outcome.type === 'deferred' || outcome.type === 'canceled') {
                    this.deps.publish(session.id, null)
                }
                return outcome
            })
        this.running.set(machineId, { sessionId: session.id, done: settled })
        this.deps.publish(session.id, { state: 'restarting', waitingFor: [] })
        return true
    }

    private record(session: Session, force: boolean): SessionBuildRestart {
        const existing = session.metadata?.buildRestart
        const fromCliMtimeMs = existing ? existing.fromCliMtimeMs : session.metadata?.startedCliMtimeMs
        return {
            state: 'stopping',
            startedAt: this.now(),
            ...(fromCliMtimeMs !== undefined ? { fromCliMtimeMs } : {}),
            ...(session.collaborationMode ?? existing?.collaborationMode
                ? { collaborationMode: session.collaborationMode ?? existing?.collaborationMode } : {}),
            ...((existing ? existing.neverStarted : this.deps.neverStarted(session)) ? { neverStarted: true as const } : {}),
            ...(force ? { force: true as const } : {})
        }
    }

    private async restart(sessionId: string, machineId: string, force: boolean): Promise<RestartOutcome> {
        const interrupted = () => this.disposed || this.canceled.has(sessionId)
        let session = this.deps.getSession(sessionId)
        if (!session) return { type: 'canceled' }
        if (session.active && !isBuildRestartInProgress(session.metadata)) {
            const canReturn = await this.deps.canReturn(session)
            if (interrupted()) return { type: 'canceled' }
            // After a failure the old process has to go even when its runner is back on the same build.
            const retry = session.metadata?.buildRestart?.state === 'failed'
            if (!canReturn || !this.runnerSettled(machineId) || (!retry && !this.outdated(session))) return { type: 'deferred' }
            // It may have ended meanwhile.
            session = this.deps.getSession(sessionId)
            if (!session) return { type: 'canceled' }
        }
        // Left by a hub that stopped halfway: the stop may already be under way.
        const recovering = isBuildRestartInProgress(session.metadata)
        const starting = recovering && session.metadata?.buildRestart?.state === 'starting'
        // One whose conversation nobody confirmed is stopped and started again below.
        if (recovering && session.active && this.deps.resumeSettled(session) && (starting || (this.outdated(session) === false && !this.maybeEnding(session)))) {
            // It had already returned; only the record was left.
            this.deps.writeRecord(session, null)
            return this.outdated(session) === false ? { type: 'restarted', sessionId } : { type: 'deferred' }
        }
        const stopRequested = starting || (recovering && session.metadata?.buildRestart?.stopRequested === true)
        if (!session.active && !stopRequested && !force) {
            // The last hub had not stopped anything yet, so it went away by itself.
            this.deps.writeRecord(session, null)
            return { type: 'canceled' }
        }

        // From here new prompts are stored and not handed to the old process.
        const record = this.record(session, force)
        this.deps.writeRecord(session, { ...record, ...(stopRequested ? { stopRequested: true as const } : {}) })

        // A turn can have begun just before the hold took effect. Only a
        // heartbeat sent after it says that none did. A stop already asked for
        // may be under way, so that one is only finished.
        if (session.active && !force && !stopRequested) {
            const heldAt = this.now()
            const heard = await this.until(() => interrupted()
                || (this.heartbeatAt.get(sessionId) ?? 0) > heldAt
                || this.deps.getSession(sessionId)?.active !== true, HEARTBEAT_WAIT_MS)
            if (interrupted()) return { type: 'canceled' }
            session = this.deps.getSession(sessionId)
            if (!session) return { type: 'canceled' }
            // Gone quiet does not mean gone: it may be working without its connection.
            // The runner is checked again too: it may have been upgraded or replaced meanwhile.
            if (!session.active || !heard || this.deps.waitReasons(session).length > 0
                || !this.runnerSettled(machineId) || !this.outdated(session)) {
                this.deps.writeRecord(session, null)
                return { type: 'deferred' }
            }
        }

        const { hostPid } = session.metadata ?? {}
        this.deps.writeRecord(session, { ...record, stopRequested: true, ...(hostPid !== undefined ? { fromPid: hostPid } : {}) })
        const deadline = this.now() + STOP_DEADLINE_MS
        for (;;) {
            try {
                await this.deps.stop(sessionId)
                break
            } catch (error) {
                // Usually the old process is still exiting. Never go on, and
                // never leave it stopped, on an unconfirmed stop.
                if (interrupted()) return { type: 'canceled' }
                if (!this.deps.getMachine(machineId)?.active) return { type: 'waiting' }
                if (this.now() >= deadline) return { type: 'failed', error: error instanceof Error ? error.message : String(error) }
                await this.sleep(STOP_RETRY_MS)
                if (interrupted()) return { type: 'canceled' }
            }
        }
        if (interrupted()) return { type: 'canceled' }
        session = this.deps.getSession(sessionId)
        if (!session) return { type: 'canceled' }
        this.deps.writeRecord(session, { ...record, state: 'starting' })

        const started = await this.deps.start(this.deps.getSession(sessionId) ?? session)
        if (interrupted()) return { type: 'canceled' }
        if (started.type === 'error') {
            return started.code === 'no_machine_online' ? { type: 'waiting' } : { type: 'failed', error: started.message }
        }

        // Coming back is not enough: it has to run its runner's build.
        const returned = await this.until(() => {
            if (interrupted()) return true
            const current = this.deps.getSession(started.sessionId)
            return current?.active === true && this.outdated(current) === false
        }, RETURN_WAIT_MS)
        if (interrupted()) return { type: 'canceled' }
        // Up, but on a third build: the binary was replaced again meanwhile. Nothing
        // is left to bring back, and the next tick compares it like any other session.
        const back = this.deps.getSession(started.sessionId)
        const build = back?.metadata?.startedCliMtimeMs
        const replaced = !returned && back?.active === true && build !== undefined && build !== record.fromCliMtimeMs
        if (!returned && !replaced) return { type: 'failed', error: 'The session did not come back on the new build in time' }
        // Resume can merge the row into another one.
        for (const id of new Set([sessionId, started.sessionId])) {
            const current = this.deps.getSession(id)
            if (current?.metadata?.buildRestart) this.deps.writeRecord(current, null)
        }
        return replaced ? { type: 'deferred' } : { type: 'restarted', sessionId: started.sessionId }
    }

    private async until(condition: () => boolean, timeoutMs: number): Promise<boolean> {
        const deadline = this.now() + timeoutMs
        while (!condition()) {
            if (this.now() >= deadline) return false
            await this.sleep(POLL_MS)
        }
        return true
    }
}
