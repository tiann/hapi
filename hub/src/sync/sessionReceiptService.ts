import {
    SESSION_RECEIPT_MAX_PENDING,
    buildSessionReceiptMessageLocalId,
    extractSearchableMessageText,
    formatSessionReceiptMessage,
    SESSION_RECEIPT_MAX_AGE_MS,
    TURN_ABORTED_MESSAGE,
    unwrapRoleWrappedRecordEnvelope,
    type RegisterSessionReceiptRequest,
    type SessionReceipt,
    type SessionReceiptOutcome
} from '@hapi/protocol'
import { extractAssistantMarkdown } from '@hapi/protocol/messages'
import { createHash } from 'node:crypto'
import type { Store, StoredMessage } from '../store'
import { toPublicSessionReceipt, type StoredSessionReceipt } from '../store/sessionReceipts'

/**
 * Receipts: the hub waits for a session's turn to end and posts the reply
 * back into the session that messaged it.
 *
 * `ping_peer`'s `waitForReply` does this waiting inside the sender's own CLI
 * process, so the reply is lost when that process exits first, and only nine
 * flavors report a turn end that way. Here the wait is a row in SQLite. The
 * hub already observes every session's `thinking` flag, so any flavor works,
 * and the sender can end its turn, stop, or restart.
 *
 * Nothing polls the model. Two kinds of thing settle a receipt, and only
 * these: the hub seeing the child's turn end (`thinking` going true →
 * false, the child posting a turn-end marker, its session ending); and, for
 * a turn that ended while the hub was not looking, evidence found on a
 * later look — the child gone for a grace period, or idle ever since it
 * took the message. A look on a timer by itself never concludes anything:
 * after a restart the hub's cache says "not thinking" about every session,
 * including ones in the middle of a turn. Whenever a look finds nothing to
 * report yet, the next look is scheduled for when something could settle it.
 *
 * A receipt is registered per message, but a worker answers per turn: several
 * messages steered into one turn share its reply. So whatever can be reported
 * to a parent about a child goes out as one message, which settles every
 * receipt it answers.
 */

/**
 * How long a child that merely stopped being heard from is given to come
 * back before its silence is final: a restarted hub, a network gap, a laptop
 * that went to sleep. A child that says so itself (a turn-end marker, the
 * session ending) is believed at once.
 */
export const RECEIPT_AWAY_GRACE_MS = 30 * 60_000
/**
 * How long a child that took the message has to sit idle — not thinking,
 * with nothing blocking it — before that is read as "its turn is over" when
 * no end of turn was reported. Long, on purpose: the hub cannot tell a
 * worker that finished quietly from one that is working in a way its
 * `thinking` flag does not show, and reporting a turn over too early means
 * the real reply is never forwarded.
 */
export const RECEIPT_IDLE_AFTER_READ_MS = 2 * 60_000
/**
 * The same, for a child with work it left running in the background (a dev
 * server, a long job). A turn can be over while that goes on, so it must not
 * hold the receipt for good — but it is a sign of a worker that was active,
 * so it buys more time.
 */
export const RECEIPT_BACKGROUND_IDLE_MS = 10 * 60_000
/** Cadence of the slow re-check while there is nothing to settle yet. */
export const RECEIPT_RECHECK_MS = 10 * 60_000
const RETRY_BASE_MS = 15_000
const RETRY_MAX_MS = 60_000
const FOLLOW_UP_MAX_RETRIES = 5

export type ReceiptSessionView = {
    id: string
    name?: string | null
    flavor?: string | null
    active: boolean
    thinking: boolean
    /** The session cannot go on by itself: a request it is waiting on, a tool call still running. */
    blocked?: boolean
    /** Work it left running in the background; its turn can be over while this is true. */
    background?: boolean
}

export class SessionReceiptLimitError extends Error {
    readonly code = 'too_many_pending_receipts'
    constructor() {
        super(`At most ${SESSION_RECEIPT_MAX_PENDING} receipts may wait on one session at a time`)
    }
}

export type SessionReceiptDeps = {
    store: Pick<Store, 'sessionReceipts' | 'messages'>
    /** The hub's cached idea of a session. For deciding anything, use what came through `observe`. */
    getSession: (sessionId: string) => ReceiptSessionView | null
    /** Resume the session if it is not active; false when that could not be done now. */
    wake: (sessionId: string) => Promise<boolean>
    sendMessage: (sessionId: string, payload: { text: string; localId: string }) => Promise<void>
    now?: () => number
    /** Injectable so tests do not wait on real timers. */
    setTimer?: (callback: () => void, delayMs: number) => unknown
    clearTimer?: (handle: unknown) => void
    log?: (message: string, detail: Record<string, unknown>) => void
}

export type ReceiptState = { thinking: boolean; active: boolean; blocked?: boolean; background?: boolean }

/**
 * How a look at a receipt came about. `final`: the child's own runtime
 * reported the end of its turn or session, so what it wrote is the answer.
 * `turn-end`: the hub saw the child stop thinking. `look`: anything else — a
 * timer, a retry, the hub starting — which by itself proves nothing.
 */
export type ReceiptSignal = 'look' | 'turn-end' | 'final'

type ReceiptTimerKind = 'look' | 'retry'

/** What to report, and when the child said its `text` and `latest` (see `StoredSessionReceipt.saidAt`). */
type SettledOutcome<T = SessionReceiptOutcome> = { outcome: T; saidAt?: number[] }

/**
 * What a child's turn ended on, and the transcript row the reply was read from. `sawLaterPrompt`: the child
 * has taken a newer prompt since, so this turn end is not the task's.
 */
type HeldTurnEnd = SettledOutcome<SessionReceiptOutcome | null> & { replyId: string | null; sawLaterPrompt?: boolean; closedReply?: { text: string; replyId: string | null } }

/**
 * What the child did with the message a receipt answers. Null while the
 * child has not taken the message yet.
 */
/** Whether a row is the CLI's echo of a prompt the hub delivered (`meta.isTranscriptEcho`). */
function isTranscriptEcho(content: unknown): boolean {
    if (typeof content !== 'object' || content === null) return false
    const meta = (content as { meta?: unknown }).meta
    return typeof meta === 'object' && meta !== null && (meta as { isTranscriptEcho?: unknown }).isTranscriptEcho === true
}

/**
 * Agents that leave a row in the transcript at the end of every turn: Codex a
 * `ready`, Claude a `turn_duration` even when more input is queued, or a note
 * that the user stopped the turn. The others
 * post `ready` only once their queue is empty, so for them two turns can
 * follow each other with nothing in between.
 */
const FLAVORS_MARKING_EVERY_TURN_END: ReadonlySet<string> = new Set(['claude', 'codex'])

/** How a row ends a turn: the `ready` event a child posts, the duration of the turn just over, or the note that it was stopped. */
function turnEndKind(content: unknown): 'ready' | 'duration' | 'aborted' | null {
    const inner = unwrapRoleWrappedRecordEnvelope(content)?.content
    if (typeof inner !== 'object' || inner === null) return null
    const { type, data } = inner as { type?: unknown; data?: unknown }
    if (typeof data !== 'object' || data === null) return null
    const row = data as { type?: unknown; subtype?: unknown; message?: unknown }
    if (type === 'event' && row.type === 'ready') return 'ready'
    if (type === 'event' && row.type === 'message' && row.message === TURN_ABORTED_MESSAGE) return 'aborted'
    if (type === 'output' && row.type === 'system' && row.subtype === 'turn_duration') return 'duration'
    return null
}

/** Rows after a position, in display order. */
function* rowsAfter(store: Pick<Store, 'messages'>, sessionId: string, start: { at: number; seq: number }): Generator<StoredMessage> {
    const PAGE_SIZE = 200
    let cursor = start
    while (true) {
        const page = store.messages.getMessagesAfterPosition(sessionId, PAGE_SIZE, cursor)
        yield* page
        if (page.length < PAGE_SIZE) return
        const last = page[page.length - 1]!
        cursor = { at: last.invokedAt ?? last.createdAt, seq: last.seq }
    }
}

/**
 * The rows after a task, in the order things happened. Display order breaks a
 * tie in time by `seq`, which puts a prompt that was queued earlier before
 * the end of the turn it waited for. A prompt taken in the same millisecond
 * as a turn end is read as taken after it, since a turn ending is what lets a
 * queued prompt start. For the task itself that makes such a turn end, and
 * what was said up to it, the previous turn's. The transcript cannot tell this
 * from a turn that was picked up, answered and ended within one millisecond;
 * that one is reported as having no reply rather than risk quoting another's.
 */
function* rowsInTurnOrder(rows: Iterable<StoredMessage>, taskAt: number): Generator<StoredMessage> {
    const settle = (group: StoredMessage[]): StoredMessage[] => {
        const end = group.map((row) => turnEndKind(row.content) !== null).lastIndexOf(true)
        if (end === -1) return group
        const isPrompt = (row: StoredMessage) => unwrapRoleWrappedRecordEnvelope(row.content)?.role === 'user'
        const upToEnd = group.slice(0, end + 1)
        const isTaskTime = (group[0]!.invokedAt ?? group[0]!.createdAt) === taskAt
        return [
            ...(isTaskTime ? [] : upToEnd.filter((row) => !isPrompt(row))),
            ...upToEnd.filter(isPrompt),
            ...group.slice(end + 1)
        ]
    }
    let group: StoredMessage[] = []
    for (const row of rows) {
        const first = group[0]
        if (first && (first.invokedAt ?? first.createdAt) !== (row.invokedAt ?? row.createdAt)) {
            yield* settle(group)
            group = []
        }
        group.push(row)
    }
    yield* settle(group)
}

/**
 * Whether a reply says what the one already recorded says, formatting aside.
 * An older hub recorded the searchable text, which must not be flattened a
 * second time: that can take away characters the reply really has.
 */
function sameReply(recorded: string, reply: string): boolean {
    const plain = (text: string) => extractSearchableMessageText({ role: 'agent', content: { type: 'text', text } })?.text ?? text
    return recorded === reply || recorded === plain(reply) || plain(recorded) === plain(reply)
}

type ReceiptReplyInput = {
    childSessionId: string
    taskLocalId: string
    childActive: boolean
    childFlavor?: string | null
    /** The task's turn is known to have ended by then: a prompt taken later is not part of it. */
    turnOverAt?: number | null
}

export function computeSessionReceiptOutcome(
    store: Pick<Store, 'messages'>,
    input: ReceiptReplyInput
): SessionReceiptOutcome | null {
    return findSessionReceiptReply(store, input).outcome
}

/** The outcome, and the transcript row the reply was read from. */
function findSessionReceiptReply(
    store: Pick<Store, 'messages'>,
    input: ReceiptReplyInput
): HeldTurnEnd {
    const { childSessionId, taskLocalId } = input
    const lookup = store.messages.lookupQueuedMessage(childSessionId, taskLocalId)
    if (lookup.status === 'absent') return { outcome: { type: 'canceled' }, replyId: null }
    // Not read yet. Whether that is final is the caller's decision (the child may come back).
    if (lookup.status !== 'invoked') return { outcome: null, replyId: null }
    const task = lookup.message
    const taskSeq = store.messages.getSeqById(childSessionId, task.id)
    if (taskSeq === null) return { outcome: { type: 'canceled' }, replyId: null }

    // Scan in transcript display order starting strictly after this task's
    // consumption position `(invoked_at, seq)`: a task queued during an earlier
    // turn gets a lower `seq` than that turn's final answer, so scanning by
    // `seq` alone would mistake the previous turn's answer for this task's.
    // Prompts consumed together with the task share its `invokedAt` and its
    // turn. A prompt taken later starts another turn if one has ended since the
    // task. If none has, it was steered into the task's turn, and what the
    // worker said before it was only progress: the reply is what the turn ends
    // on. For an agent that does not mark every turn end the two look the same,
    // so both what it said before that prompt and what it said last are kept.
    //
    // The CLI's echo of the prompt is not one: Claude replays each prompt the
    // hub delivers as a `user` row, stamped invoked when it reaches the hub,
    // right after the task and before any reply. Taken for a later prompt it
    // ended every turn before the first word of the answer.
    let reply: string | null = null
    let replyId: string | null = null
    let replyAt = 0
    let sawLaterPrompt = false
    let turnEnded = false
    /** What the child said before a prompt that may or may not have been steered in. */
    let beforeUnclearPrompt: { text: string | null; replyId: string | null; replyAt: number } | null = null
    const marksEveryTurnEnd = FLAVORS_MARKING_EVERY_TURN_END.has(input.childFlavor ?? '')
    // The latest reply a `ready` row closed: a finished turn's, whatever was said after it.
    let closedReply: { text: string; replyId: string | null } | undefined
    const taskAt = task.invokedAt ?? task.createdAt
    // Claude's rows carry the runner's clock and prompts the hub's. With the runner's behind, a turn end can sort
    // before the task it belongs to, so when it reached the hub counts as well.
    let checkedUntil = taskAt
    const turnEndArrivedBy = (until: number): boolean => {
        const since = checkedUntil
        checkedUntil = Math.max(since, until)
        return store.messages.getMessagesReceivedBetween(childSessionId, { afterSeq: taskSeq, since, until })
            .some((row) => turnEndKind(row.content) !== null)
    }
    for (const row of rowsInTurnOrder(rowsAfter(store, childSessionId, { at: taskAt, seq: taskSeq }), taskAt)) {
        if (isTranscriptEcho(row.content)) continue
        const turnEnd = turnEndKind(row.content)
        if (turnEnd !== null) {
            turnEnded = true
            if (turnEnd === 'ready' && reply !== null && reply.trim().length > 0 && !beforeUnclearPrompt) closedReply = { text: reply, replyId }
            continue
        }
        const extracted = extractSearchableMessageText(row.content)
        // A prompt with no searchable text counts too (attachments only).
        if (extracted?.role === 'user' || unwrapRoleWrappedRecordEnvelope(row.content)?.role === 'user') {
            if (row.invokedAt == null || row.invokedAt === task.invokedAt) continue
            if (turnEnded || (input.turnOverAt != null && row.invokedAt > input.turnOverAt)
                || (marksEveryTurnEnd && turnEndArrivedBy(row.invokedAt))) {
                sawLaterPrompt = true
                break
            }
            if (!marksEveryTurnEnd) beforeUnclearPrompt ??= { text: reply, replyId, replyAt }
            continue
        }
        if (!extracted) continue
        reply = extractAssistantMarkdown(row.content) ?? extracted.text
        replyId = row.id
        replyAt = row.invokedAt ?? row.createdAt
    }
    if (reply !== null && reply.trim().length > 0) {
        if (!beforeUnclearPrompt) return { outcome: { type: 'replied', text: reply }, saidAt: [replyAt], replyId, sawLaterPrompt, closedReply }
        const before = beforeUnclearPrompt.text?.trim() ? beforeUnclearPrompt.text : null
        const later = before === null ? { unconfirmed: true as const }
            : beforeUnclearPrompt.replyId !== replyId ? { latest: reply } : {}
        const saidAt = before === null ? [replyAt] : [beforeUnclearPrompt.replyAt, replyAt]
        return { outcome: { type: 'replied', text: before ?? reply, ...later }, saidAt, replyId, sawLaterPrompt: true }
    }
    return {
        outcome: input.childActive ? { type: 'no-reply' } : { type: 'died', reason: 'it stopped before replying' },
        replyId: null
    }
}

export class SessionReceiptService {
    /** child session id → the receipts waiting on it. */
    private readonly watched = new Map<string, Set<string>>()
    /**
     * What a session last reported about itself in this process. Only for
     * sessions with a receipt waiting, and only from `observe`: the hub's
     * cached state after a restart says "not thinking" about every session,
     * including ones in the middle of a turn.
     */
    private readonly observed = new Map<string, ReceiptState>()
    /** Since when a session has been continuously observed active, unblocked and not thinking. */
    private readonly idleSince = new Map<string, number>()
    /** Receipts whose child is away with nothing settled yet: since when. */
    private readonly awaySince = new Map<string, number>()
    private readonly inFlight = new Set<string>()
    private readonly failures = new Map<string, number>()
    /** Follow-ups being sent, by parent and localId: receipts answered by the same reply share one message. */
    private readonly followUpSends = new Map<string, Promise<void>>()
    /** Turn ends that came in while a receipt was sending; handled once the send is over. */
    private readonly heldTurnEnds = new Map<string, HeldTurnEnd>()
    /**
     * The one timer per receipt, when it is due, and what it is for: a `look`
     * re-reads the child's transcript, a `retry` sends a reply that is
     * already settled and only failed to go out.
     */
    private readonly timers = new Map<string, { handle: unknown; due: number; kind: ReceiptTimerKind }>()

    constructor(private readonly deps: SessionReceiptDeps) {}

    private get store(): SessionReceiptDeps['store'] {
        return this.deps.store
    }

    private now(): number {
        return this.deps.now?.() ?? Date.now()
    }

    private setTimer(receiptId: string, delayMs: number, callback: () => void, kind: ReceiptTimerKind = 'look'): void {
        this.clearTimer(receiptId)
        const handle = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
            this.timers.delete(receiptId)
            callback()
        }, delayMs)
        this.timers.set(receiptId, { handle, due: this.now() + delayMs, kind })
    }

    /**
     * Make sure the receipt is looked at by `delayMs` from now: a timer
     * already set for later is brought forward; one set for sooner stays.
     * (Heartbeats cannot push a look out, and a nearer deadline is never
     * hidden behind a farther one.)
     */
    private lookBy(receiptId: string, delayMs: number): void {
        const existing = this.timers.get(receiptId)
        if (existing && existing.due <= this.now() + delayMs) return
        this.setTimer(receiptId, delayMs, () => this.check(receiptId), 'look')
    }

    private clearTimer(receiptId: string): void {
        const timer = this.timers.get(receiptId)
        if (!timer) return
        this.timers.delete(receiptId)
        ;(this.deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(timer.handle)
    }

    private track(childSessionId: string, receiptId: string): void {
        const set = this.watched.get(childSessionId) ?? new Set<string>()
        set.add(receiptId)
        this.watched.set(childSessionId, set)
    }

    private untrack(receiptId: string): void {
        // Whatever session the receipt waits on by now: a delivery that was in flight while its child was merged
        // still holds the id from before.
        for (const [childSessionId, set] of this.watched) {
            if (!set.delete(receiptId)) continue
            if (set.size === 0) {
                this.watched.delete(childSessionId)
                // Nothing waits on this session any more: forget what it said about itself.
                this.observed.delete(childSessionId)
                this.idleSince.delete(childSessionId)
            }
        }
        this.awaySince.delete(receiptId)
        this.failures.delete(receiptId)
        this.heldTurnEnds.delete(receiptId)
        this.clearTimer(receiptId)
    }

    /**
     * How long the child has been away with this receipt unresolved; 0 while
     * it is active. The clock starts the first time it is seen away, so the
     * grace period is measured from when it disappeared, not from when it
     * happens to be looked at.
     */
    private awayFor(receiptId: string, child: ReceiptSessionView | null): number {
        if (child?.active) {
            this.awaySince.delete(receiptId)
            return 0
        }
        const now = this.now()
        const since = this.awaySince.get(receiptId)
        if (since === undefined) {
            this.awaySince.set(receiptId, now)
            return 0
        }
        return now - since
    }

    /**
     * When the child took the message this receipt answers, or null while it
     * has not.
     */
    private takenAt(receipt: StoredSessionReceipt, childSessionId: string): number | null {
        const lookup = this.store.messages.lookupQueuedMessage(childSessionId, receipt.taskLocalId)
        return lookup.status === 'invoked' ? lookup.message.invokedAt : null
    }

    /**
     * Whether the child took the message and has been observed idle ever
     * since — for long enough to call its turn over. Idle means not thinking,
     * not away, and with nothing blocking it. It is what settles a turn whose
     * end the hub did not see: it ended while the hub was down, or the child
     * was out of reach and came back finished. A worker that is thinking, or
     * held up on a request or a running tool call, is never idle, so this
     * cannot cut a turn it can see short.
     */
    private idleAfterReading(receipt: StoredSessionReceipt, child: ReceiptSessionView | null): boolean {
        if (!child?.active || child.blocked) return false
        const since = this.idleSince.get(child.id)
        const takenAt = this.takenAt(receipt, child.id)
        if (since === undefined || takenAt === null) return false
        // Idle ever since it took the message, for the quiet period. A worker that was already idle when it took
        // the message and never showed work has been idle all through it: the quiet period counts from the take,
        // not from whenever its last turn ended.
        return this.now() - Math.max(since, takenAt) >= this.quietPeriod(child)
    }

    /** How long this child has to sit idle before that counts as a finished turn. */
    private quietPeriod(child: ReceiptSessionView | null): number {
        return child?.background ? RECEIPT_BACKGROUND_IDLE_MS : RECEIPT_IDLE_AFTER_READ_MS
    }

    /** Load what a previous hub process left waiting and settle what already finished. */
    sweep(): void {
        const now = this.now()
        const waiting: StoredSessionReceipt[] = []
        for (const receipt of this.store.sessionReceipts.listUnsettled()) {
            if (receipt.state === 'delivering') {
                // The previous process claimed this receipt and died before
                // recording how it went. The message is the record: if it is
                // in the parent's transcript the receipt went out, and if it
                // is not, the receipt is still to be delivered.
                if (this.wasSent(receipt)) {
                    this.store.sessionReceipts.markDelivered(receipt.id, now)
                    continue
                }
                this.store.sessionReceipts.release(receipt.id)
            }
            waiting.push(receipt)
        }
        // Receipts whose outcome was already settled before the restart retry
        // delivery right away; unsettled ones wait for their child's next
        // heartbeat (or the expiry sweep, for one that is gone).
        for (const receipt of waiting) {
            this.track(receipt.childSessionId, receipt.id)
            if (receipt.outcome) {
                // A reply a `ready` marker closed after the one stored here goes out once this one has.
                const closed = this.replyNow(receipt).closedReply
                const stored = receipt.outcome.type === 'replied' ? receipt.outcome.text : ''
                if (closed && !sameReply(stored, closed.text)) {
                    this.heldTurnEnds.set(receipt.id, { outcome: { type: 'replied', text: closed.text }, replyId: closed.replyId })
                }
                this.setTimer(receipt.id, 0, () => this.check(receipt.id), 'retry')
            } else {
                this.waitForChild(receipt.id, this.deps.getSession(receipt.childSessionId))
            }
        }
        this.store.sessionReceipts.deleteSettledBefore(now - SESSION_RECEIPT_MAX_AGE_MS)
        this.recoverFollowUps()
    }

    /**
     * A follow-up waiting for its retry lives only in a timer, so a restart drops it. The transcript still has
     * it: a delivered receipt whose child's last reply came before a `ready` marker and
     * differs from what was reported. Send those again; the parent may not be back yet, so look a few times.
     */
    private recoverFollowUps(attempt = 1): void {
        let waitingForParent = false
        for (const receipt of this.store.sessionReceipts.listDelivered(this.now() - SESSION_RECEIPT_MAX_AGE_MS)) {
            if (this.inFlight.has(`follow-up:${receipt.id}`)) continue
            // Delivered by a hub that quoted what came before a steered prompt as the reply. Its recorded reply
            // differs from the turn's real one without anything having been lost, so there is nothing to recover.
            if (receipt.carrierId === null) continue
            // What a `ready` marker closed counts, whatever the transcript says after it (a newer prompt, more output).
            const closed = this.replyNow(receipt).closedReply
            if (!closed) continue
            const turnEnd: HeldTurnEnd = { outcome: { type: 'replied', text: closed.text }, replyId: closed.replyId }
            if (receipt.outcome?.type === 'replied' && sameReply(receipt.outcome.text, closed.text)) continue
            if (!this.deps.getSession(receipt.parentSessionId)?.active) {
                waitingForParent = true
                continue
            }
            void this.followUp(receipt, turnEnd)
        }
        if (waitingForParent && attempt <= FOLLOW_UP_MAX_RETRIES) {
            const delay = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS)
            this.setTimer('recover-follow-ups', delay, () => this.recoverFollowUps(attempt + 1), 'retry')
        }
    }

    /** A machine came back: what was deferred for its sessions may go out now. */
    retryPending(): void {
        for (const receipt of this.store.sessionReceipts.listUnsettled()) {
            if (receipt.state === 'pending') {
                this.setTimer(receipt.id, 0, () => this.check(receipt.id), receipt.outcome ? 'retry' : 'look')
            }
        }
    }

    /** Children a session is still waiting on (newest first). */
    watchedChildrenOf(parentSessionId: string): string[] {
        return this.store.sessionReceipts.listPendingChildSessions(parentSessionId)
    }

    /** Idempotent per (child, parent, message): a second registration returns the first receipt. */
    register(childSessionId: string, request: RegisterSessionReceiptRequest): SessionReceipt {
        const existing = this.store.sessionReceipts.findLive(
            childSessionId, request.parentSessionId, request.taskLocalId
        )
        if (existing) return toPublicSessionReceipt(existing)
        if (this.store.sessionReceipts.listPendingForParent(request.parentSessionId).length >= SESSION_RECEIPT_MAX_PENDING) {
            throw new SessionReceiptLimitError()
        }
        const receipt = this.store.sessionReceipts.insert({ ...request, childSessionId, now: this.now() })
        this.track(receipt.childSessionId, receipt.id)
        // What follows depends on the child's turn; the timer is only the slow look for a child that never reports one.
        this.waitForChild(receipt.id, this.deps.getSession(childSessionId))
        return toPublicSessionReceipt(receipt)
    }

    /**
     * The child reported its state: a heartbeat, a state patch, the expiry
     * sweep finding it gone. Everything the service concludes about a child
     * comes from here, never from the hub's cache — after a restart the cache
     * says "not thinking" about every session, including ones mid-turn.
     */
    observe(sessionId: string, state: ReceiptState): void {
        if (!this.watched.has(sessionId)) return
        if (state.active) {
            for (const receiptId of this.watched.get(sessionId) ?? []) {
                this.awaySince.delete(receiptId)
            }
        }
        const previous = this.noteState(sessionId, state)
        const turnEnded = previous?.thinking === true && !state.thinking
        const changed = !previous
            || previous.thinking !== state.thinking
            || previous.active !== state.active
            || (previous.blocked === true) !== (state.blocked === true)
            || (previous.background === true) !== (state.background === true)
        if (turnEnded || changed) this.evaluate(sessionId, state, turnEnded)
    }

    /**
     * The inactivity sweep found the session gone. It stopped being heard
     * from; whether it stopped thinking is not known, so this is not a turn
     * end and not idleness — the look it triggers starts the away clock and
     * nothing more, and the session's next heartbeat is not read as the end
     * of a turn either.
     */
    onExpired(sessionId: string): void {
        if (!this.watched.has(sessionId)) return
        this.observed.set(sessionId, { thinking: false, active: false })
        for (const receipt of this.store.sessionReceipts.listPendingForChild(sessionId)) {
            void this.deliver(receipt.id, 'look', true)
        }
    }

    /** Record what a session said, without acting on it. Returns what it had said before, if anything. */
    private noteState(sessionId: string, state: ReceiptState): ReceiptState | undefined {
        const previous = this.observed.get(sessionId)
        const now = this.now()
        this.observed.set(sessionId, {
            thinking: state.thinking,
            active: state.active,
            blocked: state.blocked === true,
            background: state.background === true
        })
        if (state.thinking || state.blocked || !state.active) {
            this.idleSince.delete(sessionId)
        } else if (!this.idleSince.has(sessionId)) {
            this.idleSince.set(sessionId, now)
        }
        return previous
    }

    /**
     * The child posted a turn-end marker (a `ready` row). Flavors whose
     * `thinking` flag is unreliable end their turns this way, so the
     * transcript is trusted over that flag here.
     */
    onTurnEndMarker(sessionId: string): void {
        const since = this.now() - SESSION_RECEIPT_MAX_AGE_MS
        // What this turn ended on, for receipts that already settled an earlier reply and have not sent it yet
        // (sending now, or waiting to retry): handled once that is out (#2930).
        for (const receiptId of this.watched.get(sessionId) ?? []) {
            const receipt = this.store.sessionReceipts.get(receiptId)
            const turnEnd = receipt && (receipt.outcome || this.inFlight.has(receiptId)) ? this.replyNow(receipt) : null
            if (turnEnd && !turnEnd.sawLaterPrompt) this.heldTurnEnds.set(receiptId, turnEnd)
        }
        if (this.watched.has(sessionId)) this.settleFromTranscript(sessionId)
        for (const receipt of this.store.sessionReceipts.listDeliveredForChild(sessionId, since)) {
            const turnEnd = this.replyNow(receipt)
            // A turn end after a newer prompt is that prompt's: what came before it may be unfinished.
            if (turnEnd.sawLaterPrompt) continue
            if (this.inFlight.has(`follow-up:${receipt.id}`)) this.heldTurnEnds.set(receipt.id, turnEnd)
            else void this.followUp(receipt, turnEnd)
        }
    }

    private replyNow(receipt: StoredSessionReceipt): HeldTurnEnd {
        return findSessionReceiptReply(this.store, {
            childSessionId: receipt.childSessionId,
            taskLocalId: receipt.taskLocalId,
            childActive: true,
            childFlavor: this.deps.getSession(receipt.childSessionId)?.flavor,
            turnOverAt: receipt.settledAt ?? receipt.deliveredAt
        })
    }

    /** Whether the message answering this receipt is in the parent's transcript, whatever the record says. */
    private wasSent(receipt: StoredSessionReceipt): boolean {
        return this.store.messages.lookupQueuedMessage(
            receipt.parentSessionId, buildSessionReceiptMessageLocalId(receipt.carrierId ?? receipt.id)
        ).status !== 'absent'
    }

    /** A turn end that came in while the receipt was sending: handle it now that the send is over. */
    private releaseHeldTurnEnd(receiptId: string): void {
        const held = this.heldTurnEnds.get(receiptId)
        this.heldTurnEnds.delete(receiptId)
        const receipt = held ? this.store.sessionReceipts.get(receiptId) : null
        if (held && receipt?.state === 'delivered') void this.followUp(receipt, held)
    }

    /**
     * A receipt goes out once, at the end of the child's turn. Some workers
     * start another turn on their own afterwards — a background job they
     * were waiting on finished — and only that turn has the real answer
     * (#2930). When such a turn ends, still with no newer prompt from anyone,
     * and the child's reply to the task changed, post it as a follow-up. The
     * reply is the one captured when the turn ended, retries included: the
     * child may be on another turn by then.
     */
    private async followUp(receipt: StoredSessionReceipt, turnEnd: HeldTurnEnd, attempt = 1): Promise<void> {
        const key = `follow-up:${receipt.id}`
        const { outcome, replyId } = turnEnd
        // A newer turn end replaces a retry still waiting with an older one.
        this.clearTimer(key)
        if (outcome?.type !== 'replied' || !receipt.outcome) return
        const previous = receipt.outcome.type === 'replied' ? receipt.outcome.text : ''
        if (sameReply(previous, outcome.text)) return
        // Not woken for this: a delivered receipt outlives its parent being archived, and an archived
        // session must not be resumed. A parent that stopped since can still inspect_peer.
        if (!this.deps.getSession(receipt.parentSessionId)?.active) return
        // Keyed on the reply row (and its text, should the row be revised): the same transition twice is two
        // messages, the same reply seen again after a restart is one, and so is one that answers several receipts.
        const identity = `${replyId ?? ''}\0${outcome.text}`
        const localId = buildSessionReceiptMessageLocalId(`follow-up:${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`)
        this.inFlight.add(key)
        try {
            await this.sendFollowUp(receipt, outcome, localId)
            this.store.sessionReceipts.updateDeliveredOutcome(receipt.id, outcome)
        } catch (error) {
            // A send can be refused for a moment (the parent mid history action): try again a few times.
            const retry = attempt <= FOLLOW_UP_MAX_RETRIES
            const delay = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS)
            this.deps.log?.('[session-receipt] follow-up deferred', {
                receiptId: receipt.id,
                reason: error instanceof Error ? error.message : String(error),
                retryInMs: retry ? delay : null
            })
            if (retry) {
                this.setTimer(key, delay, () => {
                    const fresh = this.store.sessionReceipts.get(receipt.id)
                    if (fresh?.state === 'delivered') void this.followUp(fresh, turnEnd, attempt + 1)
                }, 'retry')
            }
        } finally {
            this.inFlight.delete(key)
        }
        this.releaseHeldTurnEnd(receipt.id)
    }

    private async sendFollowUp(receipt: StoredSessionReceipt, outcome: SessionReceiptOutcome, localId: string): Promise<void> {
        const key = `${receipt.parentSessionId}\0${localId}`
        const sending = this.followUpSends.get(key)
        if (sending) return sending
        if (this.store.messages.lookupQueuedMessage(receipt.parentSessionId, localId).status !== 'absent') return
        const text = formatSessionReceiptMessage({
            childSessionId: receipt.childSessionId,
            childName: this.deps.getSession(receipt.childSessionId)?.name?.trim() || receipt.childSessionId.slice(0, 8),
            outcomes: [outcome]
        })
        const send = this.deps.sendMessage(receipt.parentSessionId, { text, localId })
        this.followUpSends.set(key, send)
        try {
            await send
        } finally {
            this.followUpSends.delete(key)
        }
    }

    /**
     * The child's process ended its session. That is a final turn boundary:
     * report what it wrote without waiting to see whether it comes back. A
     * message it never read keeps waiting for it.
     */
    onSessionEnded(sessionId: string): void {
        if (!this.watched.has(sessionId)) return
        this.noteState(sessionId, { thinking: false, active: false })
        this.settleFromTranscript(sessionId)
    }

    /**
     * A session was merged into another: its receipts are waited on under the
     * surviving id from now on. What it said about itself moves with them —
     * otherwise its next heartbeat under the new id looks like a first one,
     * and the end of the turn it was on is not recognised as one.
     */
    followMergedSession(fromSessionId: string, toSessionId: string): void {
        const moved = this.watched.get(fromSessionId)
        if (!moved) return
        this.watched.delete(fromSessionId)
        const set = this.watched.get(toSessionId) ?? new Set<string>()
        for (const receiptId of moved) set.add(receiptId)
        this.watched.set(toSessionId, set)
        this.moveHeard(this.observed, fromSessionId, toSessionId)
        this.moveHeard(this.idleSince, fromSessionId, toSessionId)
    }

    /** What the merged-away session said about itself belongs to its survivor, unless the survivor was heard too. */
    private moveHeard<T>(notes: Map<string, T>, fromSessionId: string, toSessionId: string): void {
        const heard = notes.get(fromSessionId)
        notes.delete(fromSessionId)
        if (heard !== undefined && !notes.has(toSessionId)) notes.set(toSessionId, heard)
    }

    /** A session was deleted: nothing that waited on it, or that it waited on, can be settled any more. */
    forgetSession(sessionId: string): void {
        for (const receiptId of [...(this.watched.get(sessionId) ?? [])]) {
            // One already on its way out is left to finish; its record would otherwise say it never went.
            if (this.inFlight.has(receiptId)) continue
            this.store.sessionReceipts.markUndeliverable(receiptId, 'failed', this.now())
            this.untrack(receiptId)
        }
        for (const receipt of this.store.sessionReceipts.listUnsettled()) {
            if (receipt.parentSessionId !== sessionId || this.inFlight.has(receipt.id)) continue
            this.store.sessionReceipts.markUndeliverable(receipt.id, 'failed', this.now())
            this.untrack(receipt.id)
        }
    }

    dispose(): void {
        for (const receiptId of [...this.timers.keys()]) this.clearTimer(receiptId)
    }

    private settleFromTranscript(sessionId: string): void {
        for (const receipt of this.store.sessionReceipts.listPendingForChild(sessionId)) {
            void this.deliver(receipt.id, 'final')
        }
    }

    private evaluate(sessionId: string, state: ReceiptState, turnEnded: boolean): void {
        for (const receipt of this.store.sessionReceipts.listPendingForChild(sessionId)) {
            if (state.thinking) {
                // Still working on something: the end of that turn will look, and a look scheduled now would only
                // be cleared then. A reply that is settled and waiting to go out keeps its own retry — this new
                // turn is not its concern, and may last a long time.
                const timer = this.timers.get(receipt.id)
                if (!timer || timer.kind === 'look') this.clearTimer(receipt.id)
                continue
            }
            void this.deliver(receipt.id, turnEnded ? 'turn-end' : 'look')
        }
    }

    /** The child has not produced anything to report yet: look again when the next thing that could settle it is due. */
    private waitForChild(receiptId: string, child: ReceiptSessionView | null): void {
        const receipt = this.store.sessionReceipts.get(receiptId)
        if (!receipt || receipt.state !== 'pending') return
        // Starts the away clock if the child is away (and drops it if the child is back).
        this.awayFor(receiptId, child)
        const awaySince = this.awaySince.get(receiptId)
        let delay = RECEIPT_RECHECK_MS
        if (awaySince !== undefined) {
            delay = Math.min(delay, RECEIPT_AWAY_GRACE_MS - (this.now() - awaySince))
        } else if (child) {
            // The moment `idleAfterReading` waits for. Only while that deadline is still ahead: once it has
            // passed without the rule applying (the child is held up), nothing is gained by looking again soon.
            const since = this.idleSince.get(child.id)
            const takenAt = this.takenAt(receipt, child.id)
            if (since !== undefined && takenAt !== null) {
                const untilIdle = this.quietPeriod(child) - (this.now() - Math.max(since, takenAt))
                if (untilIdle > 0) delay = Math.min(delay, untilIdle)
            }
        }
        this.lookBy(receiptId, Math.max(1, delay))
    }

    private check(receiptId: string): void {
        const receipt = this.store.sessionReceipts.get(receiptId)
        if (!receipt || receipt.state !== 'pending' || this.inFlight.has(receiptId)) return
        void this.deliver(receiptId)
    }

    /**
     * What the child did with the message, or null while that is not settled.
     * Only two things settle a receipt: the child's own report that it
     * finished (`final`), and the hub seeing its turn end (`turn-end`). A
     * look on a timer settles nothing on its own; what it may conclude is
     * bounded by evidence — the child gone for the grace period, the message
     * gone, or the child idle since it took the message.
     */
    private outcomeOf(receipt: StoredSessionReceipt, child: ReceiptSessionView | null, signal: ReceiptSignal): SettledOutcome | null {
        const { outcome, saidAt } = findSessionReceiptReply(this.store, {
            childSessionId: receipt.childSessionId,
            taskLocalId: receipt.taskLocalId,
            childActive: child?.active ?? false,
            childFlavor: child?.flavor
        })
        const found = outcome && { outcome, saidAt }
        if (signal !== 'look') return found
        if (this.awayFor(receipt.id, child) >= RECEIPT_AWAY_GRACE_MS) {
            // Gone for long enough: its last word is its reply, and silence about the rest is final.
            if (outcome?.type === 'replied' || outcome?.type === 'died') return found
            if (outcome === null) return { outcome: { type: 'died', reason: 'it stopped before reading the message' } }
        }
        if (outcome?.type === 'canceled') return found
        if ((outcome?.type === 'replied' || outcome?.type === 'no-reply') && this.idleAfterReading(receipt, child)) return found
        return null
    }

    private defer(receiptId: string, reason: string): void {
        this.store.sessionReceipts.release(receiptId)
        const failures = (this.failures.get(receiptId) ?? 0) + 1
        this.failures.set(receiptId, failures)
        const delay = Math.min(RETRY_BASE_MS * 2 ** (failures - 1), RETRY_MAX_MS)
        this.deps.log?.('[session-receipt] delivery deferred', { receiptId, reason, retryInMs: delay })
        const receipt = this.store.sessionReceipts.get(receiptId)
        if (receipt) this.setTimer(receiptId, delay, () => void this.deliver(receiptId), 'retry')
    }

    /** A receipt that waited too long, or whose message is in the parent already, is settled here without sending. */
    private settledWithoutSending(receipt: StoredSessionReceipt, now: number): boolean {
        if (now - receipt.createdAt > SESSION_RECEIPT_MAX_AGE_MS) {
            this.store.sessionReceipts.markUndeliverable(receipt.id, 'expired', now)
            this.untrack(receipt.id)
            return true
        }
        // A previous attempt may have persisted the message and then failed before recording it: the message is the record.
        if (this.wasSent(receipt)) {
            this.store.sessionReceipts.settleDelivered(receipt.id, now)
            this.releaseHeldTurnEnd(receipt.id)
            this.untrack(receipt.id)
            return true
        }
        return false
    }

    /** What to tell the parent now: a reply already settled, or what this look settles. Null: nothing yet. */
    private outcomeToSend(
        receipt: StoredSessionReceipt, child: ReceiptSessionView | null, signal: ReceiptSignal
    ): SettledOutcome | null {
        if (receipt.outcome) return { outcome: receipt.outcome, saidAt: receipt.saidAt ?? undefined }
        const settled = this.outcomeOf(receipt, child, signal)
        // A marker for a turn that ran before this message was sent has nothing to report about it.
        if (!settled || (signal === 'final' && settled.outcome.type === 'canceled')) return null
        // Persist before attempting wake/delivery so a hub restart does not lose a settled reply.
        this.store.sessionReceipts.recordOutcome(receipt.id, settled.outcome, this.now(), settled.saidAt)
        return settled
    }

    /**
     * Send the receipt if there is something to report, together with every
     * other one between the same two sessions that can be answered now;
     * otherwise make sure there is a later look. `wentAway`: the session was
     * found gone, so its cached `thinking` is not trusted to mean "still
     * working".
     */
    async deliver(receiptId: string, signal: ReceiptSignal = 'look', wentAway = false): Promise<void> {
        if (this.inFlight.has(receiptId)) return
        const receipt = this.store.sessionReceipts.get(receiptId)
        if (!receipt || receipt.state !== 'pending') return
        const now = this.now()
        if (this.settledWithoutSending(receipt, now)) return
        const child = this.deps.getSession(receipt.childSessionId)
        // Still working; the end of its turn will call again. (A reply already settled is not the business of
        // whatever turn the child has moved on to.)
        const working = child?.thinking === true && signal !== 'final' && !wentAway
        if (working && !receipt.outcome) return
        if (!this.outcomeToSend(receipt, child, signal)) {
            this.waitForChild(receiptId, child)
            return
        }
        // Everything up to the claims runs in one go, so the looks at the other receipts that the same turn end
        // triggers find them claimed.
        const claimed: Array<SettledOutcome & { id: string; takenAt: number }> = []
        for (const candidate of this.store.sessionReceipts.listPendingForChild(receipt.childSessionId)) {
            if (candidate.parentSessionId !== receipt.parentSessionId || this.inFlight.has(candidate.id)) continue
            if (candidate.id !== receiptId && this.settledWithoutSending(candidate, now)) continue
            if (working && !candidate.outcome) continue
            const settled = this.outcomeToSend(candidate, child, signal)
            if (settled && this.store.sessionReceipts.claim(candidate.id, receiptId)) {
                claimed.push({ ...settled, id: candidate.id, takenAt: this.takenAt(candidate, candidate.childSessionId) ?? 0 })
            }
        }
        // In the order the child took the messages; they may have been registered in another.
        claimed.sort((a, b) => a.takenAt - b.takenAt)
        if (claimed.length === 0) return
        for (const { id } of claimed) this.inFlight.add(id)
        const fail = () => {
            for (const { id } of claimed) {
                this.store.sessionReceipts.markUndeliverable(id, 'failed', now)
                this.untrack(id)
            }
        }
        const defer = (reason: string) => {
            for (const { id } of claimed) this.defer(id, reason)
        }
        try {
            const parent = this.deps.getSession(receipt.parentSessionId)
            if (!parent) {
                fail()
                return
            }
            if (!parent.active && !(await this.deps.wake(parent.id))) {
                defer('parent_not_active')
                return
            }
            // Waking can resume the parent under a new id, and the child may have been merged while this waited:
            // from here on the receipt is read again, not the copy taken before the await.
            const live = this.store.sessionReceipts.get(receiptId)
            if (!live || live.state !== 'delivering') return
            const parentId = live.parentSessionId
            const childId = live.childSessionId
            if (!this.deps.getSession(parentId)) {
                fail()
                return
            }
            const localId = buildSessionReceiptMessageLocalId(receiptId)
            // A previous attempt may have persisted the message before failing to record it.
            if (this.store.messages.lookupQueuedMessage(parentId, localId).status === 'absent') {
                const childNow = this.deps.getSession(childId)
                const text = formatSessionReceiptMessage({
                    childSessionId: childId,
                    childName: childNow?.name?.trim() || child?.name?.trim() || childId.slice(0, 8),
                    outcomes: claimed.map(({ outcome, saidAt, takenAt }) => ({ ...outcome, saidAt: saidAt ?? [takenAt] }))
                })
                await this.deps.sendMessage(parentId, { text, localId })
            }
            const deliveredAt = this.now()
            for (const { id } of claimed) this.store.sessionReceipts.markDelivered(id, deliveredAt)
            for (const { id } of claimed) {
                this.releaseHeldTurnEnd(id)
                this.untrack(id)
            }
        } catch (error) {
            defer(error instanceof Error ? error.message : String(error))
        } finally {
            for (const { id } of claimed) this.inFlight.delete(id)
        }
    }
}
