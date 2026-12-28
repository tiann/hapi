import { randomUUID } from 'node:crypto'
import { isBlockedNotifyStatus, normalizeNotifyStatus, notifyBlockerKey } from '@hapi/protocol'
import type { MachineHealth, Session } from '@hapi/protocol/types'

export const CONTINUE_MESSAGE_LOCAL_ID_PREFIX = 'hapi-continue:'

export type Interruption = {
    /** Which of the session's processes is gone. */
    process: string
    /** When the session was last known to be running. */
    at: number
    /** It was idle, but waiting for something that its process would have told it about. */
    waiting?: boolean
    /** All it had to do was take an earlier message to continue. */
    queued?: boolean
    /** Its process died by itself, not with the machine. */
    killed?: boolean
}

export function continuePrompt({ waiting, killed }: Pick<Interruption, 'waiting' | 'killed'>): string {
    return `[hapi] This session was ${waiting ? 'waiting for something' : 'cut off mid-turn'} when `
        + `${killed ? 'its process was killed, possibly because the machine ran out of memory' : 'its machine restarted'}. `
        + 'Commands and background tasks you had running are gone. '
        + (waiting
            ? 'Check what you were waiting for, then continue or start waiting for it again.'
            : 'Check what was already done, then continue.')
}

/** After this many without another prompt in between, the work itself may be what takes the machine down. */
const MAX_IN_A_ROW = 3
const MAX_AGE_MS = 24 * 60 * 60_000
const MAX_ATTEMPTS = 5
const RETRY_BASE_MS = 15_000
/** From here on, a session whose process was killed waits: starting it could get the next one killed. */
const MAX_MEMORY_PERCENT = 90

type PendingTurn = Interruption & {
    sessionId: string
    machineId: string
    addedAt: number
    /** How many starts in a row were for the same message, including the next one. */
    starts: number
    attempts: number
    retryAt: number
}

/**
 * Continues sessions that a machine restart or the death of their process cut
 * off mid-turn, or while they waited for something: reopens them and tells each
 * agent to carry on. Each machine starts them one after another, to spread the
 * load; the turns themselves run side by side, as they did before.
 * Opt-in through HAPI_CONTINUE_INTERRUPTED_SESSIONS.
 */
export class InterruptedTurnContinuer {
    private readonly pending = new Set<PendingTurn>()
    /** By session: the last turn that has been dealt with. */
    private readonly settled = new Map<string, PendingTurn>()
    /** By machine: the newest reading when a session was last killed or started there. */
    private readonly outdatedReadings = new Map<string, number>()
    private readonly busyMachines = new Set<string>()

    constructor(private readonly deps: {
        getSession: (sessionId: string) => Session | undefined
        isMachineOnline: (machineId: string) => boolean
        getMachineHealth: (machineId: string) => MachineHealth | null | undefined
        /** When a terminal last went on to open it. */
        openedInTerminalAt: (sessionId: string) => number | undefined
        /** localIds of the newest prompts that reached the agent, newest first. */
        getNewestPromptIds: (sessionId: string, limit: number) => string[]
        /** Whether an earlier message to continue has not reached the agent yet. */
        hasQueuedMessage: (sessionId: string) => boolean
        /** Starts the session if needed; the id it runs under, or null when that failed. */
        wake: (sessionId: string) => Promise<string | null>
        /** Resolves once the prompts that are being translated for it are stored. Undefined if there are none. */
        whenTranslated: (sessionId: string) => Promise<void> | undefined
        sendMessage: (sessionId: string, payload: { text: string; localId: string }) => Promise<void>
        now?: () => number
    }) {}

    add(sessionId: string, machineId: string, interruption: Interruption): void {
        const known = this.find(sessionId)
        const last = known ?? this.settled.get(sessionId)
        // The runner repeats a report until it hears that it arrived.
        if (interruption.process === last?.process) return
        if (interruption.killed) this.expectNewReading(machineId)
        // The process that was to continue this turn died before it could, so that attempt has failed.
        if (interruption.at === known?.at) {
            Object.assign(known, interruption)
            return
        }
        // Not updated in place: an attempt for the earlier one may be under way.
        if (known) this.pending.delete(known)
        const starts = interruption.queued && last ? last.starts + 1 : 1
        this.pending.add({ ...interruption, sessionId, machineId, addedAt: this.now(), starts, attempts: 0, retryAt: 0 })
    }

    /** Both expiring a session and resuming it can merge it into another one. */
    followMergedSession(fromSessionId: string, toSessionId: string): void {
        const turn = this.find(fromSessionId)
        if (!turn) return
        if (this.find(toSessionId)) this.pending.delete(turn)
        else turn.sessionId = toSessionId
    }

    tick(): void {
        for (const { machineId } of this.pending) {
            if (this.busyMachines.has(machineId) || !this.deps.isMachineOnline(machineId)) continue
            this.busyMachines.add(machineId)
            void this.continueTurnsOn(machineId).finally(() => this.busyMachines.delete(machineId))
        }
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private find(sessionId: string): PendingTurn | undefined {
        return [...this.pending].find((turn) => turn.sessionId === sessionId)
    }

    private settle(turn: PendingTurn): void {
        // Otherwise it was cut off again, or merged, since.
        if (this.pending.delete(turn)) this.settled.set(turn.sessionId, turn)
    }

    private expectNewReading(machineId: string): void {
        const reading = this.deps.getMachineHealth(machineId)
        if (reading) this.outdatedReadings.set(machineId, reading.collectedAt)
    }

    private hasFreeMemory(machineId: string): boolean {
        const reading = this.deps.getMachineHealth(machineId)
        return reading?.memoryPercent !== undefined
            && reading.memoryPercent < MAX_MEMORY_PERCENT
            && reading.collectedAt !== this.outdatedReadings.get(machineId)
    }

    private async continueTurnsOn(machineId: string): Promise<void> {
        for (const turn of this.pending) {
            if (turn.machineId !== machineId || turn.retryAt > this.now()) continue
            try {
                const isDone = !this.shouldContinue(turn.sessionId, turn)
                if (!isDone && turn.killed && !this.hasFreeMemory(machineId)) continue
                if (isDone || await this.continueTurn(turn)) {
                    this.settle(turn)
                    continue
                }
            } catch (error) {
                console.warn('[interrupted-turns] continuing failed', { sessionId: turn.sessionId, error })
            }
            turn.attempts += 1
            turn.retryAt = this.now() + RETRY_BASE_MS * 2 ** (turn.attempts - 1)
            if (turn.attempts >= MAX_ATTEMPTS) {
                console.warn('[interrupted-turns] giving up', { sessionId: turn.sessionId })
                this.settle(turn)
            }
        }
    }

    private shouldContinue(sessionId: string, turn: PendingTurn): boolean {
        if (this.now() - turn.at > MAX_AGE_MS) return false
        const session = this.deps.getSession(sessionId)
        if (!session || session.metadata?.lifecycleState === 'archived') return false
        // Somebody has already picked the session up again.
        if ((session.lastUserMessageAt ?? 0) > turn.addedAt) return false
        const openedInTerminalAt = this.deps.openedInTerminalAt(sessionId)
        if (openedInTerminalAt !== undefined && openedInTerminalAt >= turn.at) return false
        // A person works in its terminal, or has to answer something first.
        if (session.agentState?.controlledByUser === true || session.agentState?.startingMode === 'pty') return false
        if (Object.keys(session.agentState?.requests ?? {}).length > 0) return false
        const report = session.lastNotify
        if (report && isBlockedNotifyStatus(report.status)
            // These only say that it waits, not that it needs somebody.
            && !['waiting', 'pending'].includes(normalizeNotifyStatus(report.status))
            && !session.blockedAck?.keys?.includes(notifyBlockerKey(report.at))) return false
        if (turn.starts > MAX_IN_A_ROW) return false
        const prompts = this.deps.getNewestPromptIds(sessionId, MAX_IN_A_ROW)
        return prompts.length < MAX_IN_A_ROW || prompts.some((id) => !id.startsWith(CONTINUE_MESSAGE_LOCAL_ID_PREFIX))
    }

    private async continueTurn(turn: PendingTurn): Promise<boolean> {
        const hasQueuedMessage = this.deps.hasQueuedMessage(turn.sessionId)
        // Somebody has cancelled it.
        if (turn.queued && !hasQueuedMessage) return true
        try {
            const activeSessionId = await this.deps.wake(turn.sessionId)
            if (!activeSessionId) return false
            // Somebody may have picked it up while it was starting.
            let translated: Promise<void> | undefined
            while ((translated = this.deps.whenTranslated(activeSessionId))) await translated
            // Or it was cut off again.
            if (!this.pending.has(turn) || !this.shouldContinue(activeSessionId, turn)) return true
            if (!this.deps.getSession(activeSessionId)?.active) return false
            if (!hasQueuedMessage) {
                await this.deps.sendMessage(activeSessionId, {
                    text: continuePrompt(turn),
                    localId: `${CONTINUE_MESSAGE_LOCAL_ID_PREFIX}${randomUUID()}`
                })
            }
            console.log(`[interrupted-turns] continued ${activeSessionId}`)
            return true
        } finally {
            // One that came in meanwhile does not include all of this session.
            this.expectNewReading(turn.machineId)
        }
    }
}
