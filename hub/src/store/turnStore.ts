import type { Database } from 'bun:sqlite'

import {
    abandonSessionTurnRecovery,
    closeDanglingSessionTurns,
    closeSessionTurn,
    confirmOpenHubPromptTurn,
    evidenceNotAfter,
    listSessionTurns,
    openSessionTurn,
    resumeInterruptedSessionTurn,
    sessionHadProvenanceTurnForCompletion,
    sessionHadTurnStartingAtOrAfter,
    transferSessionTurns,
    type SessionTurn,
    type SessionTurnEndReason,
    type SessionTurnTrigger
} from './turns'

export { evidenceNotAfter }

/** When agents were working: one row per stretch a session was thinking. */
export class TurnStore {
    constructor(private readonly db: Database) {}

    open(sessionId: string, namespace: string, startedAt: number, trigger: SessionTurnTrigger): boolean {
        return openSessionTurn(this.db, sessionId, namespace, startedAt, trigger)
    }

    /** Record `confirmed_at` on an open `hub_prompt` (keeps started_by). */
    confirmOpenHubPrompt(sessionId: string, confirmedAt: number): boolean {
        return confirmOpenHubPromptTurn(this.db, sessionId, confirmedAt)
    }

    close(sessionId: string, endedAt: number, reason: SessionTurnEndReason): boolean {
        return closeSessionTurn(this.db, sessionId, endedAt, reason)
    }

    closeDangling(now: number, recoveryWindowMs: number): string[] {
        return closeDanglingSessionTurns(this.db, now, recoveryWindowMs)
    }

    resumeInterrupted(sessionId: string, now: number): boolean {
        return resumeInterruptedSessionTurn(this.db, sessionId, now)
    }

    abandonRecovery(sessionId: string): void {
        abandonSessionTurnRecovery(this.db, sessionId)
    }

    list(namespace: string, since: number, until: number): SessionTurn[] {
        return listSessionTurns(this.db, namespace, since, until)
    }

    hadTurnStartingAtOrAfter(sessionId: string, atOrAfter: number): boolean {
        return sessionHadTurnStartingAtOrAfter(this.db, sessionId, atOrAfter)
    }

    hadProvenanceTurnForCompletion(
        sessionId: string,
        waitHubAt: number,
        completionHubAt: number,
        completionAuthorAt: number
    ): boolean {
        return sessionHadProvenanceTurnForCompletion(
            this.db,
            sessionId,
            waitHubAt,
            completionHubAt,
            completionAuthorAt
        )
    }

    transferSession(fromSessionId: string, toSessionId: string, now: number = Date.now()): void {
        transferSessionTurns(this.db, fromSessionId, toSessionId, now)
    }
}
