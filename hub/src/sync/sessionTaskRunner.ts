import {
    buildSessionTaskMessageLocalId,
    nextRepeatRunAt,
    type SessionTaskErrorCode
} from '@hapi/protocol'
import type { Store } from '../store'
import {
    SESSION_TASK_RUN_RETENTION_MS,
    sessionTaskRunPreview,
    type StoredSessionTask
} from '../store/sessionTasks'
import type { SessionWakeResult, WakeableSession } from './sessionWakeGate'

/**
 * Drives session tasks on the hub's 5s tick.
 *
 * One prompt per task is outstanding at a time:
 *
 * - `deliver` inserts the task's next prompt and records its localId.
 * - `settle` runs once the CLI acknowledges taking that prompt, and moves the
 *   task on: a `queue` task schedules its next prompt `intervalMs` after the
 *   acknowledgement, a `repeat` task stays on its fixed grid.
 *
 * A `repeat` task that comes due while its previous prompt is still waiting
 * skips that slot, so a busy agent never has a second prompt stacked on it.
 * The first skipped slot of a prompt is one line in the history, then at
 * most one an hour for as long as that prompt keeps waiting; every skipped
 * slot is announced (`session-tasks-changed`), since the next run moves.
 *
 * Every run leaves a line in the run history (`session_task_runs`): a prompt
 * sent (stamped when the agent takes it, or flipped to `cancelled`), a slot
 * skipped, or a run that could not go out.
 */

/** Times the hub wakes a session for one pending prompt before it stops and reports `prompt_not_taken`. */
export const SESSION_TASK_MAX_PENDING_WAKE_ATTEMPTS = 3
/** How often run-history rows past the retention age are deleted. */
export const SESSION_TASK_RUN_PRUNE_INTERVAL_MS = 60 * 60 * 1000
/**
 * How often a skipped slot is written to the history again while the same
 * prompt keeps waiting: the first skipped slot always is, then at most one
 * an hour (an overnight outage on a one-minute task would otherwise fill
 * the history with skipped lines).
 */
export const SESSION_TASK_SKIP_REPEAT_MS = 60 * 60 * 1000

export type SessionTaskRunnerDeps = {
    store: Pick<Store, 'sessionTasks' | 'messages' | 'resolveMessageTarget'>
    getSession: (sessionId: string) => WakeableSession | null
    /** Resume the session if it is not active; the result says whether it is running now, and if not, why. */
    wake: (sessionId: string) => Promise<SessionWakeResult>
    /**
     * Insert the prompt. The last argument is consulted right before the row is
     * inserted (after any input translation): false withdraws the prompt, and
     * the answer is then false as well.
     */
    sendMessage: (sessionId: string, payload: { text: string; localId: string }, stillWanted: () => boolean) => Promise<boolean>
    /**
     * Remove a prompt the runner inserted but the task no longer counts (it
     * was deleted or paused while the insert was under way). The task says
     * which run the prompt is, so the hub can go on asking about it when no
     * CLI confirms that it dropped its copy.
     */
    cancelMessage: (sessionId: string, localId: string, task: StoredSessionTask) => Promise<void>
    /**
     * Whether an earlier copy of the prompt a run would send is still
     * unaccounted for (cancelled while no CLI could confirm it): that run
     * waits until it is. Sending it would hand the CLI a second copy under
     * the same localId, and the ask about the first would drop them both.
     */
    promptHeld?: (localId: string) => boolean
    onTasksChanged: (sessionId: string) => void
    now?: () => number
    /** How long to wait before retrying a run whose send threw. */
    retryDelayMs?: number
    pruneIntervalMs?: number
    log?: (message: string, detail: Record<string, unknown>) => void
}

/**
 * The task error that a wake failure leaves on a task. Everything that says
 * the session could not be resumed is `session_unavailable`; `send_failed`
 * is kept for a run whose insert threw (see `run`). The engine reads the
 * same classification to tell a user about a scheduled message whose
 * session will not resume (`SyncEngine.reportUnresumableScheduledMessages`).
 */
export function taskErrorCodeFor(wakeCode: string): SessionTaskErrorCode {
    switch (wakeCode) {
        case 'no_machine_online':
            return 'machine_offline'
        case 'session_archived':
            return 'session_archived'
        case 'resume_unavailable':
        case 'resume_failed':
        case 'session_not_found':
        case 'access_denied':
            return 'session_unavailable'
        default:
            return 'send_failed'
    }
}

/** The prompt the task's next run sends: the one after the last sent (queue), or the only one (repeat). */
function nextPrompt(task: StoredSessionTask): string | undefined {
    return task.kind === 'queue' ? task.items[task.runCount] : task.items[0]
}

export class SessionTaskRunner {
    private readonly inFlight = new Set<string>()
    /** Tasks the engine is working on itself (a pause taking its prompt back): the tick leaves them alone. */
    private readonly held = new Set<string>()
    private readonly retryAt = new Map<string, number>()
    /** Wake attempts so far, per pending prompt localId. */
    private readonly pendingWakeAttempts = new Map<string, number>()
    /** Per task: the prompt that was waiting and the time of the last skipped slot written to the history. */
    private readonly skipRecordedAt = new Map<string, { pendingLocalId: string; at: number }>()
    private lastPruneAt = 0

    constructor(private readonly deps: SessionTaskRunnerDeps) {}

    /**
     * Hold a task while the engine changes its pending prompt itself: no
     * tick runs or settles it until `release`. Placed before the engine's
     * first await, so a settle that must not see the prompt half-changed
     * cannot be under way (a tick settles synchronously up to its first
     * await, and the engine holds before it awaits).
     */
    hold(taskId: string): void {
        this.held.add(taskId)
    }

    release(taskId: string): void {
        this.held.delete(taskId)
    }

    /** Look at every task that needs attention now. Safe to call on every tick. */
    async tick(): Promise<void> {
        const now = this.now()
        this.pruneRuns(now)
        this.forgetEndedTasks()
        const runs: Array<Promise<void>> = []
        for (const task of this.deps.store.sessionTasks.findRunnable(now)) {
            if (this.inFlight.has(task.id) || this.held.has(task.id)) continue
            if (task.pendingLocalId === null && !this.retryElapsed(task.id, now)) continue
            const run = this.run(task, now).finally(() => {
                this.inFlight.delete(task.id)
            })
            this.inFlight.add(task.id)
            runs.push(run)
        }
        if (runs.length > 0) await Promise.all(runs)
    }

    /**
     * Drop the wake count of a prompt (`task.pendingLocalId`): the user
     * resumed its task, so the hub tries the session again from the start
     * instead of answering `prompt_not_taken` at once, or deleted the task,
     * so nothing is left to count for. A null prompt is nothing to forget.
     */
    forgetPrompt(pendingLocalId: string | null): void {
        if (pendingLocalId !== null) this.pendingWakeAttempts.delete(pendingLocalId)
    }

    private retryElapsed(taskId: string, now: number): boolean {
        const retryAt = this.retryAt.get(taskId)
        if (retryAt === undefined) return true
        if (retryAt > now) return false
        this.retryAt.delete(taskId)
        return true
    }

    /**
     * Drop what is kept per task once its row is gone. The routes (a delete,
     * an edit that ends the task) and a session that takes its tasks with it
     * remove the row without passing through `remove`. A task id is never
     * reused, so nothing of a deleted task can mislead; this only keeps the
     * maps down to the tasks that exist. A task without bookkeeping costs no
     * lookup.
     */
    private forgetEndedTasks(): void {
        for (const tasks of [this.skipRecordedAt, this.retryAt]) {
            for (const taskId of tasks.keys()) {
                if (!this.deps.store.sessionTasks.getById(taskId)) tasks.delete(taskId)
            }
        }
    }

    /** Run-history rows older than the retention age go, at most once per interval. */
    private pruneRuns(now: number): void {
        if (now - this.lastPruneAt < (this.deps.pruneIntervalMs ?? SESSION_TASK_RUN_PRUNE_INTERVAL_MS)) return
        this.lastPruneAt = now
        try {
            this.deps.store.sessionTasks.pruneRuns(now - SESSION_TASK_RUN_RETENTION_MS)
        } catch (error) {
            this.log('prune failed', error)
        }
    }

    private async run(task: StoredSessionTask, now: number): Promise<void> {
        try {
            if (task.pendingLocalId !== null) {
                await this.settle(task, now)
                return
            }
            if (task.state !== 'active' || task.nextRunAt === null || task.nextRunAt > now) return
            // The prompt goes out under the localId of its run number: while an earlier copy of it is still
            // unaccounted for (see `promptHeld`), the run waits for the next tick. The session is brought
            // up all the same, so a CLI is there to be asked about that copy; a session that is not running
            // would keep the task waiting for good once its CLI exited.
            if (this.deps.promptHeld?.(buildSessionTaskMessageLocalId(task.id, task.runCount + 1))) {
                const session = this.deps.getSession(task.sessionId)
                if (session && !session.active) await this.deps.wake(session.id)
                return
            }
            await this.deliver(task)
        } catch (error) {
            this.retryAt.set(task.id, this.now() + (this.deps.retryDelayMs ?? 15_000))
            this.log('run failed', error, task)
            const failedAt = this.now()
            if (this.deps.store.sessionTasks.setError(task.id, 'send_failed', failedAt)) {
                this.recordRun(task, { outcome: 'failed', detail: 'send_failed', now: failedAt })
                this.changed(task)
            }
        }
    }

    /** The session a prompt of this task lives in: an unfinished OpenCode /clear redirects new messages to the replacement. */
    private promptSessionId(task: StoredSessionTask): string {
        return this.deps.store.resolveMessageTarget(task.sessionId) ?? task.sessionId
    }

    /** The pending prompt was taken (or cancelled): step the task forward. */
    private async settle(task: StoredSessionTask, now: number): Promise<void> {
        const store = this.deps.store.sessionTasks
        const localId = task.pendingLocalId as string
        const session = this.deps.getSession(task.sessionId)
        const lookup = session
            ? this.deps.store.messages.lookupQueuedMessage(this.promptSessionId(task), localId)
            : ({ status: 'absent' } as const)

        if (lookup.status === 'invoked' || lookup.status === 'absent') {
            const taken = lookup.status === 'invoked'
            const consumedAt = taken ? (lookup.message.invokedAt ?? now) : now
            this.completeSend(task, localId, taken, consumedAt, now)
            return
        }
        if (lookup.status === 'indeterminate') {
            // Whether the agent took the prompt is unknown. Only the queued-message
            // bar's Retry (the row is queued again) or Discard (the row is gone) moves
            // the task on; waking the session would not deliver an indeterminate row.
            if (store.setError(task.id, 'prompt_indeterminate', now)) this.changed(task)
            return
        }

        // The row is queued again (Retry in the queued-message bar): it is plainly
        // waiting once more, so the task stops saying its take is unknown — now,
        // not when the agent gets to it.
        if (task.lastError === 'prompt_indeterminate' && store.setError(task.id, null, now)) this.changed(task)

        // Still queued (or being dispatched). A repeat task that came due again
        // while its previous prompt waits: skip the slot. The first skipped slot
        // of a prompt is a line in the history, then at most one an hour for as
        // long as that prompt keeps waiting, whatever kept it waiting (a busy
        // agent, an offline machine, an archived session). Every skipped slot
        // is announced all the same: the task's next run moved, and a client
        // that is not told keeps showing a run as due long after the hub moved
        // past it.
        if (task.kind === 'repeat' && task.state === 'active' && task.nextRunAt !== null && task.nextRunAt <= now) {
            const skippedFor = task.nextRunAt
            const nextRunAt = nextRepeatRunAt(task.nextRunAt, task.intervalMs, now)
            if (store.skipDueSlot(task.id, nextRunAt, now)) {
                if (this.skipIsWritable(task, localId, now)) {
                    this.skipRecordedAt.set(task.id, { pendingLocalId: localId, at: now })
                    this.recordRun(task, { outcome: 'skipped', scheduledFor: skippedFor, detail: 'previous_prompt_waiting', now })
                }
                this.changed(task)
            }
        }

        // The prompt is still waiting on a session that is not running: wake it
        // so the prompt is replayed to the agent, a bounded number of times.
        if (session && !session.active) {
            await this.wakeForPendingPrompt(task, localId, session.id, now)
        }
    }

    /**
     * Whether a skipped slot is written up. The first one while this prompt
     * waits always is; a later one only once `SESSION_TASK_SKIP_REPEAT_MS` has
     * passed since the last line. The bookkeeping is per hub process, so a
     * restart writes one more first line.
     */
    private skipIsWritable(task: StoredSessionTask, pendingLocalId: string, now: number): boolean {
        const last = this.skipRecordedAt.get(task.id)
        return last === undefined || last.pendingLocalId !== pendingLocalId || now - last.at >= SESSION_TASK_SKIP_REPEAT_MS
    }

    /** The task is gone: nothing of it is left to remember. */
    private remove(task: StoredSessionTask): boolean {
        this.skipRecordedAt.delete(task.id)
        return this.deps.store.sessionTasks.delete(task.id)
    }

    private completeSend(task: StoredSessionTask, localId: string, taken: boolean, consumedAt: number, now: number): void {
        const store = this.deps.store.sessionTasks
        this.pendingWakeAttempts.delete(localId)
        if (taken) store.markRunTaken(task.sessionId, localId, consumedAt)
        else store.markRunCancelled(task.sessionId, localId)
        const finished = task.kind === 'queue'
            ? task.runCount >= task.items.length
            : task.maxRuns !== null && task.runCount >= task.maxRuns
        if (finished) {
            // Nothing left to send; the prompts themselves stay in the transcript.
            this.changed(task, this.remove(task))
            return
        }
        // Queue: the next prompt follows the acknowledgement. Repeat: keep the grid,
        // unless the task was resumed while this prompt was pending (no grid left).
        const followsConsumption = task.kind === 'queue' || task.nextRunAt === null
        let nextRunAt: number | undefined | null
        if (task.state !== 'active') nextRunAt = null
        else if (followsConsumption) nextRunAt = consumedAt + task.intervalMs
        else {
            nextRunAt = undefined
            // A repeat slot that came due while this prompt was still waiting is skipped (see `settle`), also
            // when the acknowledgement landed first and the tick never saw the prompt waiting at that slot.
            // A slot due at or after the acknowledgement is the next run as usual.
            if (task.nextRunAt !== null && task.nextRunAt < consumedAt) {
                const skippedFor = task.nextRunAt
                nextRunAt = nextRepeatRunAt(task.nextRunAt, task.intervalMs, now)
                if (this.skipIsWritable(task, localId, now)) {
                    this.skipRecordedAt.set(task.id, { pendingLocalId: localId, at: now })
                    this.recordRun(task, { outcome: 'skipped', scheduledFor: skippedFor, detail: 'previous_prompt_waiting', now })
                }
            }
        }
        this.changed(task, store.settlePending(task.id, { consumedAt, nextRunAt, now }))
    }

    private async deliver(task: StoredSessionTask): Promise<void> {
        const store = this.deps.store.sessionTasks
        const session = this.deps.getSession(task.sessionId)
        if (!session) {
            // The session row is gone. Its tasks normally go with it (FK cascade).
            this.changed(task, this.remove(task))
            return
        }

        if (!session.active) {
            const outcome = await this.deps.wake(session.id)
            if (outcome.type === 'refused') {
                this.recordWakeFailure(task, outcome)
                return
            }
            if (outcome.type !== 'active') return
        }

        // The wake took time, and may have moved the task to a new session row
        // (a resume that rotated the id merges the old row away). Work from the
        // task as it is now, and send nothing once it was deleted or paused, or
        // another run already sent, in the meantime.
        const current = store.getById(task.id)
        if (!current || current.state !== 'active' || current.pendingLocalId !== null) return
        const target = this.deps.getSession(current.sessionId)
        if (!target) {
            this.changed(current, this.remove(current))
            return
        }
        await this.send(current, target)
    }

    private async send(task: StoredSessionTask, session: WakeableSession): Promise<void> {
        const store = this.deps.store.sessionTasks
        const runNumber = task.runCount + 1
        const text = nextPrompt(task)
        if (text === undefined) {
            // No prompt left: the queue is over. (Runs normally delete the task on the last acknowledgement.)
            this.changed(task, this.remove(task))
            return
        }
        const localId = buildSessionTaskMessageLocalId(task.id, runNumber)
        const preview = sessionTaskRunPreview(text)
        // A previous hub process may have inserted this prompt and stopped
        // before recording it. The localId makes that insert idempotent.
        if (this.deps.store.messages.lookupQueuedMessage(this.promptSessionId(task), localId).status === 'absent') {
            const inserted = await this.deps.sendMessage(session.id, { text, localId }, () => this.stillWanted(task, text))
            // The task changed while the prompt was prepared (an input translation takes seconds): the run it was
            // prepared for is gone, and the scheduler picks the task up as it is now. Nothing reached the CLI.
            if (!inserted) return
        }

        // The insert took time (an input translation is an LLM call): the task
        // may have been deleted or paused while the prompt was on its way. An
        // untracked prompt must not go out on its own: take it back.
        const current = store.getById(task.id)
        if (!current || current.state !== 'active') {
            await this.takeBack(task, localId)
            return
        }

        const sentAt = this.now()
        const nextRunAt = task.kind === 'repeat'
            ? nextRepeatRunAt(task.nextRunAt as number, task.intervalMs, sentAt)
            : null
        if (!store.markSent(task.id, { localId, nextRunAt, now: sentAt })) {
            // Another run counted this send in the meantime.
            await this.takeBack(task, localId)
            return
        }
        this.recordRun(task, { runNumber, localId, outcome: 'sent', preview, now: sentAt })
        this.changed(task)
    }

    /**
     * Whether the run this prompt was prepared for is still the one due: the
     * task is active, in the same session, on the same run, with the same
     * prompt and due time, and nothing else was recorded as sent meanwhile.
     */
    private stillWanted(task: StoredSessionTask, text: string): boolean {
        const current = this.deps.store.sessionTasks.getById(task.id)
        return current !== null
            && current.state === 'active'
            && current.sessionId === task.sessionId
            && current.runCount === task.runCount
            && current.pendingLocalId === null
            && current.nextRunAt === task.nextRunAt
            && nextPrompt(current) === text
    }

    /** Remove a prompt the runner inserted but no active task counts: it lives where the redirect put it. */
    private async takeBack(task: StoredSessionTask, localId: string): Promise<void> {
        try {
            await this.deps.cancelMessage(this.promptSessionId(task), localId, task)
        } catch (error) {
            this.log('could not take back an untracked prompt', error, task)
        }
    }

    private async wakeForPendingPrompt(task: StoredSessionTask, localId: string, sessionId: string, now: number): Promise<void> {
        const attempts = this.pendingWakeAttempts.get(localId) ?? 0
        if (attempts >= SESSION_TASK_MAX_PENDING_WAKE_ATTEMPTS) {
            // Woken that many times and the agent never took the prompt: stop
            // waking, show why, and let the user decide.
            if (this.deps.store.sessionTasks.setError(task.id, 'prompt_not_taken', now)) this.changed(task)
            return
        }
        const outcome = await this.deps.wake(sessionId)
        if (outcome.type === 'active') {
            this.pendingWakeAttempts.set(localId, attempts + 1)
        } else if (outcome.type === 'refused') {
            this.recordWakeFailure(task, outcome)
        }
    }

    /**
     * Put the wake failure on the task. The task stays due (nothing here
     * pauses it): the gate's backoff paces the retries, and the error clears
     * on the next run that goes out. A failure that stopped a run from going
     * out is also one history line, written when it is new for the task.
     */
    private recordWakeFailure(
        task: StoredSessionTask,
        outcome: Extract<SessionWakeResult, { type: 'refused' }>,
        now: number = this.now()
    ): void {
        const code = taskErrorCodeFor(outcome.failure.code)
        if (!this.deps.store.sessionTasks.setError(task.id, code, now)) return
        if (task.pendingLocalId === null) {
            this.recordRun(task, { outcome: 'failed', detail: code, now })
        }
        this.changed(task)
    }

    private recordRun(
        task: StoredSessionTask,
        run: {
            runNumber?: number
            localId?: string
            outcome: 'sent' | 'skipped' | 'failed'
            scheduledFor?: number | null
            detail?: string | null
            preview?: string | null
            now: number
        }
    ): void {
        this.deps.store.sessionTasks.recordRun({
            sessionId: task.sessionId,
            taskId: task.id,
            taskKind: task.kind,
            runNumber: run.runNumber ?? null,
            localId: run.localId,
            outcome: run.outcome,
            scheduledFor: run.scheduledFor === undefined ? task.nextRunAt : run.scheduledFor,
            detail: run.detail ?? null,
            // The prompt this run was about (the next one of a queue), when the caller did not pass it.
            preview: run.preview ?? sessionTaskRunPreview(nextPrompt(task) ?? task.items[0] ?? '')
        }, run.now)
    }

    private changed(task: StoredSessionTask, storeChanged: boolean = true): void {
        if (storeChanged) this.deps.onTasksChanged(task.sessionId)
    }

    private log(message: string, error: unknown, task?: StoredSessionTask): void {
        this.deps.log?.(`[session-task] ${message}`, {
            ...(task ? { taskId: task.id, sessionId: task.sessionId } : {}),
            error: error instanceof Error ? error.message : String(error)
        })
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }
}
