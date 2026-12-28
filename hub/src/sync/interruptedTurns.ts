import { randomUUID } from 'node:crypto'
import { isBlockedNotifyStatus, notifyBlockerKey } from '@hapi/protocol'
import type { Session } from '@hapi/protocol/types'

export const CONTINUE_MESSAGE_LOCAL_ID_PREFIX = 'hapi-continue:'

export const CONTINUE_PROMPT = '[hapi] This session was cut off mid-turn when its machine restarted. '
    + 'Commands and background tasks you had running are gone. '
    + 'Check what was already done, then continue.'

/** After this many without another prompt in between, the work itself may be what takes the machine down. */
const MAX_IN_A_ROW = 3
const MAX_AGE_MS = 24 * 60 * 60_000
const MAX_ATTEMPTS = 5
const RETRY_BASE_MS = 15_000

type PendingTurn = {
    sessionId: string
    machineId: string
    interruptedAt: number
    addedAt: number
    attempts: number
    retryAt: number
}

/**
 * Continues turns that a machine restart cut off: reopens their sessions and
 * tells each agent to carry on. Each machine starts them one after another, to
 * spread the load; the turns themselves run side by side, as they did before.
 * Opt-in through HAPI_CONTINUE_INTERRUPTED_SESSIONS.
 */
export class InterruptedTurnContinuer {
    private readonly pending = new Set<PendingTurn>()
    /** By session: when the last turn was cut off that has been dealt with. */
    private readonly settled = new Map<string, number>()
    private readonly busyMachines = new Set<string>()

    constructor(private readonly deps: {
        getSession: (sessionId: string) => Session | undefined
        isMachineOnline: (machineId: string) => boolean
        /** When a terminal last went on to open it. */
        openedInTerminalAt: (sessionId: string) => number | undefined
        /** localIds of the newest prompts that reached the agent, newest first. */
        getNewestPromptIds: (sessionId: string, limit: number) => string[]
        /** Starts the session if needed; the id it runs under, or null when that failed. */
        wake: (sessionId: string) => Promise<string | null>
        /** Resolves once the prompts that are being translated for it are stored. Undefined if there are none. */
        whenTranslated: (sessionId: string) => Promise<void> | undefined
        sendMessage: (sessionId: string, payload: { text: string; localId: string }) => Promise<void>
        now?: () => number
    }) {}

    add(sessionId: string, machineId: string, interruptedAt: number): void {
        const known = this.find(sessionId)
        // The runner repeats a report until it hears that it arrived.
        if (interruptedAt === (known?.interruptedAt ?? this.settled.get(sessionId))) return
        this.pending.add(Object.assign(known ?? {}, { sessionId, machineId, interruptedAt, addedAt: this.now(), attempts: 0, retryAt: 0 }))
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
        this.pending.delete(turn)
        this.settled.set(turn.sessionId, turn.interruptedAt)
    }

    private async continueTurnsOn(machineId: string): Promise<void> {
        for (const turn of this.pending) {
            if (turn.machineId !== machineId || turn.retryAt > this.now()) continue
            try {
                if (!this.shouldContinue(turn.sessionId, turn) || await this.continueTurn(turn)) {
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
        if (this.now() - turn.interruptedAt > MAX_AGE_MS) return false
        const session = this.deps.getSession(sessionId)
        if (!session || session.metadata?.lifecycleState === 'archived') return false
        // Somebody has already picked the session up again.
        if ((session.lastUserMessageAt ?? 0) > turn.addedAt) return false
        const openedInTerminalAt = this.deps.openedInTerminalAt(sessionId)
        if (openedInTerminalAt !== undefined && openedInTerminalAt >= turn.interruptedAt) return false
        // A person works in its terminal, or has to answer something first.
        if (session.agentState?.controlledByUser === true || session.agentState?.startingMode === 'pty') return false
        if (Object.keys(session.agentState?.requests ?? {}).length > 0) return false
        const report = session.lastNotify
        if (report && isBlockedNotifyStatus(report.status)
            && !session.blockedAck?.keys?.includes(notifyBlockerKey(report.at))) return false
        const prompts = this.deps.getNewestPromptIds(sessionId, MAX_IN_A_ROW)
        return prompts.length < MAX_IN_A_ROW || prompts.some((id) => !id.startsWith(CONTINUE_MESSAGE_LOCAL_ID_PREFIX))
    }

    private async continueTurn(turn: PendingTurn): Promise<boolean> {
        const activeSessionId = await this.deps.wake(turn.sessionId)
        if (!activeSessionId) return false
        // Somebody may have picked it up while it was starting.
        let translated: Promise<void> | undefined
        while ((translated = this.deps.whenTranslated(activeSessionId))) await translated
        if (!this.shouldContinue(activeSessionId, turn)) return true
        await this.deps.sendMessage(activeSessionId, {
            text: CONTINUE_PROMPT,
            localId: `${CONTINUE_MESSAGE_LOCAL_ID_PREFIX}${randomUUID()}`
        })
        console.log(`[interrupted-turns] continued ${activeSessionId}`)
        return true
    }
}
