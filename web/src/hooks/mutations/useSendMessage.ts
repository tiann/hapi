import { useMutation } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError, apiErrorMessage, type ApiClient } from '@/api/client'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'
import { makeClientSideId } from '@/lib/messages'
import {
    appendOptimisticMessage,
    getMessageWindowState,
    removeOptimisticMessage,
    subscribeMessageWindow,
    updateMessageStatus,
} from '@/lib/message-window-store'
import { abortedSendIsUnsettled, isSendAborted, markSendAborted, subscribeAbortedSends } from '@/lib/abortedSends'
import { rememberInThread } from '@/lib/pending-messages'
import { clearSendFailure, noteSendFailure } from '@/lib/sendFailures'
import { usePlatform } from '@/hooks/usePlatform'
import { readDraftWrites, type DraftWrites } from '@/lib/clearDraftsAfterSend'
import { forgetSend, keptCopiesOf, listSends, markSendAttempted, markSendFailed, outboxIsFull, rememberSend, type OutboxedSend } from '@/lib/sendOutbox'
import { pageIsGoingAway } from '@/lib/pageGoingAway'
import { isQueuedOperationPending } from '@/lib/queued-edit-recovery'
import type { MessageDeliveryMode } from '@hapi/protocol'
import { getRetryDeliveryMode } from '@/lib/messageDelivery'

export type SendMessageInput = {
    sessionId: string
    text: string
    localId: string
    createdAt: number
    attachments?: AttachmentMetadata[]
    scheduledAt?: number | null
    deliveryMode: MessageDeliveryMode
    /** The session was live when the send started, so no resume step ran. */
    live: boolean
    /** What the draft stores had written when this send left the composer (clearDraftsAfterSend). */
    draftWrites: DraftWrites[]
}

export type SendMessageAcceptance = {
    attemptId: string
}

type BlockedReason = 'no-api' | 'no-session' | 'pending' | 'outbox-full'

/**
 * Information about a send that the underlying mutation rejected.
 *
 * Surfaced via the `onError` option so the consumer can keep the typed
 * text in the composer (composer must NOT clear on 4xx/5xx or network
 * failure) and render an inline affordance.
 *
 * - `sessionId` is the session the failed send was actually targeting
 *   (post-`resolveSessionId`).  Inactive-session resume can resolve a
 *   target id, kick off async navigation, and then have the POST fail
 *   before navigation completes; without this id the consumer would
 *   restore the text into the wrong composer (the old session) and the
 *   sessionId-change effect would clear it again.
 * - `text` is the original input the user typed, captured before the
 *   mutation cleared the composer.
 * - `error` is the raw thrown value (typically `Error`) so the consumer
 *   can inspect status / message.
 * - `scheduledAt` is the absolute epoch-ms the send was bound for, or
 *   null for an immediate send.  Carried through so a failed scheduled
 *   send can be restored as a scheduled send instead of silently
 *   downgrading to immediate -- `SessionChat.handleSend` clears the
 *   pendingSchedule the moment the mutation is accepted, so without
 *   this the schedule is gone by the time onError fires.
 * - `deliveryMode` is the resolved durable intent for this exact send. Retry
 *   recovery retains queue, while turn-scoped steer safely degrades to queue
 *   because the original Pi generation can no longer be proven.
 *
 * Fired for sends of an inactive session (text and attachments alike when the
 * session was live and the hub answered `session_inactive`, attachments
 * otherwise) and for a resume that failed before any POST. A failed send to a
 * live session does not come through here: its row stays in the thread as a
 * failed bubble with a retry (see `isActive`).
 */
export type SendErrorInfo = {
    sessionId: string
    text: string
    error: unknown
    scheduledAt: number | null
    deliveryMode: MessageDeliveryMode
    /** True only after the message mutation was started. */
    mutationStarted: boolean
    /**
     * The local id of the row that went up for this send, when one did. The text is handed back
     * to the composer on the strength of this error; a composer that cannot take it (it holds a
     * draft) has the row kept as a failed one instead (`keepFailedSend`).
     */
    localId: string | null
}

export type ResolvedSession = {
    sessionId: string
    /** True after an inactive-session resume, even when the hub returns the same id. */
    resumed: boolean
}

export type SessionResolution = {
    attachments?: AttachmentMetadata[]
    /** Transfer moved hidden drafts; wait for the active composer to hydrate/re-upload. */
    deferUntilDraftHydrated?: boolean
}

export type SessionResolvedContext = {
    text: string
    attachments?: AttachmentMetadata[]
}

type UseSendMessageOptions = {
    resolveSessionId?: (sessionId: string) => Promise<ResolvedSession>
    onSessionResolved?: (
        sessionId: string,
        context: SessionResolvedContext,
    ) => void | Promise<void | SessionResolution>
    onBlocked?: (reason: BlockedReason) => void
    /**
     * The hub took the message. `sent` says what the draft stores had written when the send left
     * the composer, so that a draft stored since (a follow-up typed while the request was out)
     * is not cleared with the message's own.
     */
    onSuccess?: (sessionId: string, sent: readonly DraftWrites[]) => void
    onError?: (info: SendErrorInfo) => void
    isSessionThinking?: boolean
    /**
     * The session is live, so a send needs no resume step and the hub is the
     * only thing between the composer and the thread. That changes three things:
     *
     * - The composer is never locked by a POST in flight (`isComposerLocked`),
     *   so the next message can be typed straight away. Every row goes up the
     *   moment it is sent — in the thread while the agent is free to take it,
     *   in the queue panel while the agent is working (placeWaitingMessages) —
     *   and one message is on its way to the agent at a time: the next one is
     *   posted once the agent has taken the one before it (see
     *   SEND_ORDERING_GRACE_MS for the one limit on that wait).
     * - A send the user cancels while its POST is in flight is stopped here
     *   (`cancelSending`).
     * - A failed send keeps its row in the thread as a failed bubble with a
     *   retry, instead of handing its text back to the composer: by then the
     *   composer may well hold the next message.
     */
    isActive?: boolean
}

/** Create an optimistic message for display. Extracted as an extension point
 *  so a future floating-UI PR can route queued messages to a separate area. */
function createOptimisticMessage(input: SendMessageInput, status: 'queued' | 'sending' | 'failed'): DecryptedMessage {
    return {
        id: input.localId,
        seq: null,
        localId: input.localId,
        content: {
            role: 'user',
            content: {
                type: 'text',
                text: input.text,
                attachments: input.attachments
            },
            meta: {
                deliveryMode: input.deliveryMode,
            },
        },
        createdAt: input.createdAt,
        // Explicit null so the strict-null queued check matches. A pre-V8 hub
        // response that omits the field entirely (`undefined`) is treated as
        // already-invoked and stays in the thread, not the floating bar.
        invokedAt: null,
        scheduledAt: input.scheduledAt ?? null,
        status,
        originalText: input.text,
    }
}

function findMessageByLocalId(
    sessionId: string,
    localId: string,
): DecryptedMessage | null {
    const state = getMessageWindowState(sessionId)
    for (const message of state.messages) {
        if (message.localId === localId) return message
    }
    return null
}

/** Pull attachments off a stored optimistic user message.  The schema types
 *  `content` as `unknown`, so this is a defensive narrow: we accept only the
 *  exact shape `createOptimisticMessage` produces (`role: 'user'`, text-typed
 *  content, attachments array) and return undefined otherwise.  Used by
 *  retryMessage so an attachment send retried from the failed-bubble button
 *  re-fires with its attachments instead of becoming a text-only send. */
function getMessageAttachments(message: DecryptedMessage): AttachmentMetadata[] | undefined {
    const content = message.content as unknown
    if (
        typeof content !== 'object' ||
        content === null
    ) {
        return undefined
    }
    const outer = content as { role?: unknown; content?: unknown }
    if (outer.role !== 'user') return undefined
    const inner = outer.content as { type?: unknown; attachments?: unknown } | null
    if (!inner || inner.type !== 'text') return undefined
    if (!Array.isArray(inner.attachments) || inner.attachments.length === 0) {
        return undefined
    }
    return inner.attachments as AttachmentMetadata[]
}

/** Read the durable delivery intent from an optimistic or failed user row.
 * Old rows predate the field, and the cross-layer compatibility rule is that
 * absence means ordinary queued delivery. */
function getMessageDeliveryMode(message: DecryptedMessage): MessageDeliveryMode {
    const content = message.content as unknown
    if (typeof content !== 'object' || content === null) return 'queue'
    const meta = (content as { meta?: unknown }).meta
    if (typeof meta !== 'object' || meta === null) return 'queue'
    return (meta as { deliveryMode?: unknown }).deliveryMode === 'steer'
        ? 'steer'
        : 'queue'
}

/**
 * How long a message typed behind another one waits for the agent to take that
 * other one before it is posted anyway.
 *
 * The CLI hands the agent every prompt waiting in its queue as one turn. Posted
 * back to back, two quick messages can both be in that queue before the turn
 * starts, and reach the agent as a single prompt. So the second waits until the
 * first is taken. It does not wait for ever: with the agent busy on an earlier
 * turn the first may not be taken for minutes, and a message that exists only
 * on this device is one closed tab from gone. After this long it is posted and
 * waits in the hub's queue instead, as it always did.
 */
export const SEND_ORDERING_GRACE_MS = 2_000

/** A send due at a time still ahead: it is not on its way to the agent now. */
function isScheduledAhead(input: SendMessageInput): boolean {
    return input.scheduledAt != null && input.scheduledAt > Date.now()
}

/**
 * Whether nothing more waits on the message at the front of the order: the agent
 * took it, it can never be given, or it was dropped or cancelled and the hub has
 * answered for the cancel. A cancel in flight is not settled until then, since
 * the row the device dropped may still be on its way to the hub.
 */
function frontIsSettled(front: { sessionId: string; localId: string }): boolean {
    const row = findMessageByLocalId(front.sessionId, front.localId)
    if (row) {
        return row.invokedAt != null || row.status === 'failed'
    }
    // A row that went without a trace is settled — unless a cancel or an edit of it is still out,
    // which removes the row before the hub has answered and puts it back if the hub refuses.
    return !isSendAborted(front.sessionId, front.localId) && !isQueuedOperationPending(front.sessionId)
}

/** The hub refused the send because the session is no longer live. */
function isSessionInactiveError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && error.code === 'session_inactive'
}

/**
 * The sends of one session, in order, kept outside any component.
 *
 * Every mount of the session's page works through the same one. A page unmounted with a POST still
 * outstanding keeps draining through it, and a page opened meanwhile queues behind what is already
 * there instead of starting with what looks like a free wire. Held in the hook's own refs, a second
 * mount knew nothing of the first one's queue and its first send could reach the hub ahead of a
 * message typed before it. It is plain state, not React's: it changes while no page is mounted.
 */
type SendPipeline = {
    /** The POST on the wire, if any; `repeated` when an earlier request of the same message may have reached the hub. */
    inflight: { sessionId: string; localId: string; controller: AbortController; repeated: boolean } | null
    /**
     * Sends typed and not posted yet, in the order they were typed — and, at the head of them, the sends
     * a page mounted for the session found in the outbox and sends again, in their order: they go out
     * ahead of anything typed since (`dispatchSend`, `sentAgain`).
     */
    queued: SendMessageInput[]
    /**
     * The sends a page of this session found in the outbox and is still asking the hub about. While any
     * is, nothing else is posted: a message typed meanwhile does not go out ahead of what was sent before
     * it. Each recovery has its own, so that one left behind by a page that went does not let go of the
     * hold of the one after it.
     */
    recovery: { left: number } | null
    /** The message the queue is waiting on the agent to take before the next one is posted. */
    front: { sessionId: string; localId: string } | null
    frontCleanup: (() => void) | null
    /** Local ids handed to a mutation and not settled yet. */
    posting: Map<string, string>
    /** Sends the user cancelled in flight; their settlement has nothing left to do. */
    userAborted: Set<string>
    /** Sends handed to a mutation whose request has not started yet (it starts a few ticks later). */
    starting: Map<string, SendMessageInput>
    /** Runs a send through the mutation of the page mounted last, which goes on working after that page is gone. */
    mutate: ((input: SendMessageInput) => void) | null
    /** Moved whenever the pipeline starts or stops having a send on its hands. */
    version: number
    listeners: Set<() => void>
    /** How many pages of the session are mounted on it. */
    mounts: number
    /**
     * How the page mounted last is told of a send that failed and whose text is handed back to the
     * composer. The page that sent it may be gone by then, and another one there in its place.
     */
    reportError: ((info: SendErrorInfo) => void) | null
    /**
     * The page went out with a send of this pipeline on the wire, and its request died with it
     * (see `settleAfterGoingAway`). Should the same page be brought back as it was, what it still
     * holds in memory for the session is let go of, and the outbox is dealt with afresh.
     */
    leftOnTheWay: boolean
}

const NO_SESSION = ''
/**
 * The sends a page found in the outbox and sends again. They are in the pipeline's queue like any send,
 * so that everything done to a send waiting there is done to them, and at its head: ahead of anything
 * typed since the page was mounted.
 */
const sentAgain = new WeakSet<SendMessageInput>()
const pipelines = new Map<string, SendPipeline>()
/**
 * Sends whose text was handed back to a composer on failure, by local id, with what the hub or the
 * network said of them: if the composer turns out unable to take the text back, the message is kept
 * as a failed row from here (`keepFailedSend`). Not any pipeline's: the composer that refuses may
 * be another page's than the one that sent.
 */
const handedBack = new Map<string, { input: SendMessageInput; reason: string }>()
/**
 * The page that sent each send, for as long as that send is on its way. A send that resumes a
 * session under a new id is answered on that session's pipeline, while what can take its text
 * back is a composer of the page that sent it.
 */
const sentFrom = new WeakMap<SendMessageInput, SendPipeline>()
/** How many are kept in mind, in case the composer cannot take their text back. */
const HANDED_BACK_KEEP = 8
/**
 * Sends that failed while the agent was working on an earlier turn, by local id: should the hub's
 * echo of one turn up after all (see `rightEchoedFailedRows`), the message waits for that turn, as
 * one the hub took in the same circumstances does. What its answer would have said is known only
 * to the page that saw the failure; a failed row brought back by a reload is set right as sent.
 */
const failedWhileBusy = new Set<string>()

function pipelineFor(sessionId: string): SendPipeline {
    let pipeline = pipelines.get(sessionId)
    if (!pipeline) {
        pipeline = {
            inflight: null, queued: [], recovery: null, front: null, frontCleanup: null,
            posting: new Map(), userAborted: new Set(), starting: new Map(),
            mutate: null, version: 0, listeners: new Set(), mounts: 0, reportError: null, leftOnTheWay: false,
        }
        pipelines.set(sessionId, pipeline)
    }
    return pipeline
}

function touch(pipeline: SendPipeline): void {
    pipeline.version += 1
    for (const listener of [...pipeline.listeners]) listener()
}

const ON_THE_WIRE = 1
const TYPED_NOT_POSTED = 2

/**
 * What the pipeline has on its hands, as bits: a request on the wire, or a send typed and not
 * posted yet. `useSyncExternalStore` reads it through `pipelineActivity`.
 */
function pipelineActivity(pipeline: SendPipeline): number {
    return (pipeline.posting.size > 0 ? ON_THE_WIRE : 0) | (pipeline.queued.length > 0 ? TYPED_NOT_POSTED : 0)
}

/** The pipeline has a send on its hands: on the wire, or typed and not posted yet. */
const pipelineIsBusy = (pipeline: SendPipeline): boolean => pipelineActivity(pipeline) !== 0

/** Test seam: no session has a pipeline, as on a fresh page. */
export function resetSendPipelines(): void {
    pipelines.clear()
    handedBack.clear()
    failedWhileBusy.clear()
}

/**
 * The composer holds the text of a send that was kept here — one whose text was handed back on failure,
 * or one stopped for an edit: the outbox need not carry it any more.
 */
export function letGoOfKeptSend(localId: string): void {
    const kept = handedBack.get(localId)
    handedBack.delete(localId)
    // The session it went to, which may be another than this page's (a resumed session).
    if (kept) forgetSend(kept.input.sessionId, localId)
}

/**
 * A composer that cannot take a failed send's text back, because it holds a draft of the user's, keeps
 * the message in the thread as a failed row instead of being lost, to be retried or edited from there.
 * False when there was no such send to keep.
 */
export function keepSendAsFailed(localId: string): boolean {
    const kept = handedBack.get(localId)
    if (!kept) return false
    handedBack.delete(localId)
    rememberSend(kept.input)
    markSendFailed(kept.input.sessionId, localId, kept.reason)
    noteSendFailure(kept.input.sessionId, localId, kept.reason)
    if (findMessageByLocalId(kept.input.sessionId, localId) === null) {
        appendOptimisticMessage(kept.input.sessionId, createOptimisticMessage(kept.input, 'failed'))
    }
    return true
}

/**
 * A send was stopped on the wire for an edit. Its text needs a home until the composer has it: the
 * message's row is gone, and the hub is about to be asked whether its cancel stands. It is kept here,
 * as a send that has not gone — in the outbox, so that a page reloaded meanwhile brings it back as its
 * failed row — and let go of when the composer holds the text (`letGoOfKeptSend`), or kept as that
 * failed row when the composer cannot take it (`keepFailedSend`).
 *
 * Under a new id, not the one it was sent under: the hub was told of a cancel for that one, and a
 * retry under it would be turned away as cancelled before its arrival. The old id's entry in the
 * ledger of cancelled sends is left to settle as any other. Returns the id it is kept under, or null
 * when the row has no text to keep.
 */
export function keepStoppedSend(sessionId: string, localId: string, row: DecryptedMessage): string | null {
    if (!row.originalText) return null
    const keptAs = makeClientSideId('local')
    const input: SendMessageInput = {
        sessionId,
        text: row.originalText,
        localId: keptAs,
        createdAt: row.createdAt,
        attachments: getMessageAttachments(row),
        scheduledAt: row.scheduledAt ?? null,
        deliveryMode: getMessageDeliveryMode(row),
        // Not read: what is kept here is never posted as it is, only retried from its row, which decides anew.
        live: true,
        // Its success clears no stored draft, as a retry's does not.
        draftWrites: [{ sessionId, text: null, attachments: null }],
    }
    rememberSend(input, { keptFrom: localId })
    markSendFailed(sessionId, keptAs, '')
    handedBack.set(keptAs, { input, reason: '' })
    return keptAs
}

/**
 * Whether a send is a copy kept for an edit whose original may still go out: the hub has not said that
 * its cancel stands. Such a copy is not sent again meanwhile — a retry would send the same prompt twice
 * — and the row offers no Retry and no Edit until it has (or the entry expires).
 */
export function sendIsAwaitingCancel(sessionId: string, localId: string): boolean {
    const keptFor = listSends(sessionId).find((send) => send.input.localId === localId)?.keptFrom
    return keptFor !== undefined && abortedSendIsUnsettled(sessionId, keptFor)
}

/**
 * The message a copy was kept for went out after all: its send was stopped for an edit, the hub was not
 * asked in time, and the agent took it. The copy goes — its row and its entry in the outbox — since
 * there is nothing left of it to retry, and the thread shows the message as sent.
 */
export function dropKeptCopiesOf(sessionId: string, localId: string): void {
    for (const copy of keptCopiesOf(sessionId, localId)) {
        const copyId = copy.input.localId
        handedBack.delete(copyId)
        forgetSend(sessionId, copyId)
        clearSendFailure(sessionId, copyId)
        removeOptimisticMessage(sessionId, copyId)
    }
}

/** Hands a send to the mutation and marks it as on its way. */
function startSend(pipeline: SendPipeline, input: SendMessageInput): void {
    pipeline.posting.set(input.localId, input.sessionId)
    pipeline.starting.set(input.localId, input)
    touch(pipeline)
    pipeline.mutate?.(input)
}

/** Whether a send is cancelled, and so must not go out: by the user here, or in another tab of this browser (the ledger is shared). */
function stoppedElsewhere(input: SendMessageInput): boolean {
    return isSendAborted(input.sessionId, input.localId)
}

/**
 * Posts the next send that may go, if the wire is free, in the queue's order — and nothing at all while
 * the hub is still being asked about a send found in the outbox.
 *
 * A send found in the outbox that was cancelled meanwhile, by another tab of this browser, does not go
 * out: it goes as one stopped here is gone. Not a retry typed here: its row's earlier cancel is in the
 * ledger until the hub has answered for it, and the new attempt outruns it (`retryMessage`).
 */
function pump(pipeline: SendPipeline): void {
    if (pipeline.posting.size > 0 || pipeline.recovery !== null) return
    const front = pipeline.front
    const index = pipeline.queued.findIndex((input) => front === null || isScheduledAhead(input))
    if (index === -1) return
    const [input] = pipeline.queued.splice(index, 1)
    if (sentAgain.has(input) && stoppedElsewhere(input)) {
        dropStopped(input)
        return pump(pipeline)
    }
    startSend(pipeline, input)
}

/** A send that was waiting here and must not go out after all: it goes as one stopped here is gone, quietly. */
function dropStopped(input: SendMessageInput): void {
    clearSendFailure(input.sessionId, input.localId)
    removeOptimisticMessage(input.sessionId, input.localId)
    forgetSend(input.sessionId, input.localId)
    settleAfterDrop(pipelineFor(input.sessionId), input)
}

/** The front has been settled: nothing waits on it any more, so the queue moves. */
function releaseFront(pipeline: SendPipeline): void {
    pipeline.frontCleanup?.()
    pipeline.frontCleanup = null
    pipeline.front = null
    pump(pipeline)
}

/**
 * A message has reached the hub. The next one typed behind it now waits until the agent has taken
 * this one (see SEND_ORDERING_GRACE_MS): the window says when that happens, the aborted-sends
 * ledger says when a cancel of it is answered, and the timer says when to stop waiting.
 */
function holdTheQueueFor(pipeline: SendPipeline, input: SendMessageInput): void {
    if (!input.live || isScheduledAhead(input)) {
        pump(pipeline)
        return
    }
    const front = { sessionId: input.sessionId, localId: input.localId }
    pipeline.front = front
    let done = false
    const finish = () => {
        if (done) return
        done = true
        unsubscribeWindow()
        unsubscribeAborted()
        clearTimeout(timer)
        releaseFront(pipeline)
    }
    const check = () => {
        if (frontIsSettled(front)) finish()
    }
    const unsubscribeWindow = subscribeMessageWindow(front.sessionId, check)
    const unsubscribeAborted = subscribeAbortedSends(check)
    const timer = setTimeout(finish, SEND_ORDERING_GRACE_MS)
    pipeline.frontCleanup = finish
    // The agent may have taken it while the hub's answer was still on its way back.
    check()
    pump(pipeline)
}

/** What follows a send that reached the hub: the next one waits for the agent to take it. */
function settleAfterPost(pipeline: SendPipeline, input: SendMessageInput): void {
    pipeline.posting.delete(input.localId)
    pipeline.starting.delete(input.localId)
    touch(pipeline)
    holdTheQueueFor(pipeline, input)
}

/** What follows a send that did not reach the hub, or was stopped: nothing waits on it. */
function settleAfterDrop(pipeline: SendPipeline, input: SendMessageInput): void {
    pipeline.posting.delete(input.localId)
    pipeline.starting.delete(input.localId)
    touch(pipeline)
    pump(pipeline)
}

/**
 * What follows a request that died because the page went out with it on the wire (lib/pageGoingAway).
 *
 * It is not a failed send: the browser stopping the request says nothing of whether it reached the
 * hub, and the page that comes after asks the hub about it first (`askBeforeReplaying`). The send
 * stays in the outbox as one on its way, with its row as it is. Nothing more is posted from a page
 * on its way out either: what was typed behind it is the outbox's to send again, in its order with
 * it — a request posted now would go out without the first being asked of the hub, and ahead of it.
 */
function settleAfterGoingAway(pipeline: SendPipeline, input: SendMessageInput): void {
    pipeline.posting.delete(input.localId)
    pipeline.starting.delete(input.localId)
    pipeline.leftOnTheWay = true
}

/**
 * A send leaves this device: its row goes up at once, its POST as soon as it may go. `ahead`: one sent
 * again by a page that found it in the outbox, which goes out before anything typed since.
 */
function dispatchSend(pipeline: SendPipeline, input: SendMessageInput, options: { ahead?: true } = {}): void {
    clearSendFailure(input.sessionId, input.localId)
    // The row goes up here and now, before anything is asked of the network layer: a message the
    // user sent is in the conversation from this moment. (A retry keeps the row it already has.)
    if (findMessageByLocalId(input.sessionId, input.localId) === null) {
        appendOptimisticMessage(input.sessionId, createOptimisticMessage(input, 'sending'))
    }
    // Until the hub answers, this device is the only one holding the message: a reload must find it.
    rememberSend(input)
    if (options.ahead === true) {
        sentAgain.add(input)
        // Behind what was found and sent again before it, ahead of anything typed since this page was mounted.
        const typedSince = pipeline.queued.findIndex((queued) => !sentAgain.has(queued))
        if (typedSince === -1) pipeline.queued.push(input)
        else pipeline.queued.splice(typedSince, 0, input)
    } else {
        pipeline.queued.push(input)
    }
    touch(pipeline)
    pump(pipeline)
}

/**
 * The hub echoed a row this device had marked failed: the request did reach it after all. The hub
 * keeps no row it failed, so the row is set right — left failed, it said "not sent" and offered a
 * retry that could do nothing, the row being the hub's and carrying what the hub was sent — and it is
 * no longer this device's to carry. It takes the status its answer would have given: queued, when
 * the agent was already working when its request went out, and sent otherwise.
 */
function rightRow(sessionId: string, row: DecryptedMessage): void {
    clearSendFailure(sessionId, row.localId!)
    // The status its answer would have given: queued when the agent was already working when its
    // request went out, and sent otherwise.
    const queued = failedWhileBusy.delete(row.localId!)
    if (row.status === 'failed') updateMessageStatus(sessionId, row.localId!, queued ? 'queued' : 'sent')
    forgetSend(sessionId, row.localId!)
}

function rightEchoedFailedRows(sessionId: string): void {
    // What this device still carries because its request failed. The hub may have had it after all,
    // and its row may be right already: the agent's pickup of it sets it so, and one reaching the
    // page in the same batch as the echo does so before the pass below. Left in the outbox, a reload
    // would bring a message that was delivered back as a failed one, to be sent again.
    for (const send of listSends(sessionId)) {
        if (send.failed === null) continue
        const row = findMessageByLocalId(sessionId, send.input.localId)
        if (row && row.localId != null && typeof row.id === 'string' && row.id !== row.localId) rightRow(sessionId, row)
    }
    // A row left failed that has no entry left to bring it back by.
    for (const row of getMessageWindowState(sessionId).messages) {
        if (row.status !== 'failed' || row.localId == null || typeof row.id !== 'string' || row.id === row.localId) continue
        rightRow(sessionId, row)
    }
}

/**
 * How long after its request left the page a send is sent again by a page that comes after a
 * reload without asking more of the user: as long as the hub remembers a cancel, so that one made
 * by then is still the hub's to tell of.
 */
export const SEND_REPLAY_MAX_AGE_MS = 10 * 60_000

/**
 * A page is mounted for the session: what a page before left in the outbox is dealt with (see
 * lib/sendOutbox). What was on its way goes out again; what had failed comes back as its failed row.
 *
 * A send whose request had left the page before is not simply sent again. What became of that
 * request is not this page's to know: the hub may have it, or a cancel of it may have been made
 * from another tab of this browser or from another device — a cancel the hub remembers for ten
 * minutes, and no longer, and forgets when it restarts. So the ledger is read and the hub is asked
 * first (`askBeforeReplaying`), and the send goes out again only while the hub has nothing of it
 * and no cancel of it stands. One too old for a cancel of it to be remembered comes back as a
 * failed row, for the user to retry.
 *
 * A browser that reloads the page with a request on the wire fails it before the old page is gone.
 * That is not a failed send (`settleAfterGoingAway`): what a reload leaves is the request out and its
 * answer unknown, and it is dealt with as such.
 */
function recoverSends(pipeline: SendPipeline, sessionId: string, api: ApiClient | null, alive: () => boolean): void {
    const sends = listSends(sessionId)
    if (sends.length === 0) return
    // An echoed row that was left failed may have no outbox entry to bring it back by.
    rightEchoedFailedRows(sessionId)
    for (const send of sends) {
        const { input } = send
        if (pipeline.posting.has(input.localId) || pipeline.starting.has(input.localId)
            || pipeline.queued.some((queued) => queued.localId === input.localId)) continue
        const row = findMessageByLocalId(sessionId, input.localId)
        // The window keeps this device's own row across a reload, and brings it back as queued
        // whatever it was (message-window-store restores a row that was on its way that way), while
        // the outbox knows whether the send is still on its way or had failed.
        if (send.failed === null) {
            // Dealt with below, in their order and one after another.
            continue
        }
        const ownRow = row !== null && !(row.localId != null && typeof row.id === 'string' && row.id !== row.localId)
        if (row && !ownRow) {
            // The hub's row: the hub had it after all (set right above, if it had been left failed).
            forgetSend(sessionId, input.localId)
        } else {
            // Its failed row: brought back, or put back as failed if the window kept it as queued.
            // (Forgotten as "one the hub had", it would be dropped by the reconciliation that
            // asks the hub about the page's rows, and the message would be lost.)
            if (!row) appendOptimisticMessage(sessionId, createOptimisticMessage(input, 'failed'))
            else updateMessageStatus(sessionId, input.localId, 'failed')
            noteSendFailure(sessionId, input.localId, send.failed)
        }
    }
    if (api) void replayOnTheirWay(pipeline, sessionId, sends, api, alive)
}

/**
 * What was on its way goes out again, in the order it was sent, one after another: each is asked of the
 * hub first unless its request never left a page (`askBeforeReplaying`), and the ones behind it wait with
 * it, so that they reach the agent in the order the user sent them.
 *
 * From the moment this starts the wire is theirs: the hub is asked about each before anything typed since
 * is posted, so that a message typed while the hub is answering does not go out ahead of what was sent
 * before it, and what is sent again goes first.
 *
 * What the draft stores had written when each first left the composer is not this page's to know
 * (the counts started over with the reload), so a success clears no draft: one stored before the
 * reload is not the message's.
 */
async function replayOnTheirWay(pipeline: SendPipeline, sessionId: string, sends: OutboxedSend[], api: ApiClient, alive: () => boolean): Promise<void> {
    const onTheirWay = sends.filter((send) => send.failed === null && !spokenFor(pipeline, send.input.localId))
    if (onTheirWay.length === 0) return
    const run = { left: onTheirWay.length }
    pipeline.recovery = run
    try {
        for (const send of onTheirWay) {
            try {
                await askBeforeReplaying(pipeline, send, api, alive)
            } finally {
                // This recovery's hold, and only its own: by the time an answer comes it may have been
                // left behind by a page that went, its place taken by another's.
                if (pipeline.recovery === run && --run.left === 0) pipeline.recovery = null
            }
        }
    } finally {
        pump(pipeline)
    }
}

/** Whether a send is already in the pipeline's hands: on the wire, handed to a request, or waiting for the wire. */
function spokenFor(pipeline: SendPipeline, localId: string): boolean {
    return pipeline.posting.has(localId) || pipeline.starting.has(localId)
        || pipeline.queued.some((queued) => queued.localId === localId)
}

/** A send on its way again, as it went the first time: its row is back until the hub's echo replaces it. */
function replaySend(pipeline: SendPipeline, send: OutboxedSend): void {
    const { input } = send
    const { sessionId, localId } = input
    const row = findMessageByLocalId(sessionId, localId)
    const ownRow = row !== null && !(row.localId != null && typeof row.id === 'string' && row.id !== row.localId)
    dispatchSend(pipeline, { ...input, draftWrites: [{ sessionId, text: null, attachments: null }] }, { ahead: true })
    // Back as what it is, with its cancel, until the hub's echo replaces it.
    if (ownRow) updateMessageStatus(sessionId, localId, 'sending')
}

/**
 * Not this page's to carry any more, and nothing of it the hub's: its row goes, whatever the window
 * still shows of it — the message was cancelled, or the hub remembers a cancel of it and took nothing in.
 */
function dropRecovered(input: SendMessageInput): void {
    forgetSend(input.sessionId, input.localId)
    clearSendFailure(input.sessionId, input.localId)
    removeOptimisticMessage(input.sessionId, input.localId)
}

/**
 * Not this page's to carry any more, because the hub has the message. What the window holds of it
 * stays: the hub's own row, if the latest page or a push has already brought it — it is a queued
 * message with its cancel, as any other — or, until that comes, this device's copy waiting for the echo.
 */
function retireRecovered(input: SendMessageInput): void {
    forgetSend(input.sessionId, input.localId)
    clearSendFailure(input.sessionId, input.localId)
}

/**
 * A send whose request had left a page before this one: the hub is asked what became of it before
 * it is sent again. Had by the hub or taken by the agent, it is not sent again, and what the window
 * holds of the message stays; nor is one sent again when the hub remembers a cancel of it, or when
 * the ledger of this browser says it was cancelled in flight — by another tab, or by this page
 * before it was reloaded — and there what the window holds of it goes, the hub having no row of it.
 * Had by no one, it goes out again while it is young enough for a cancel of it to be remembered were
 * there one; once it is not, it comes back as a failed row, to be retried by hand. A hub that cannot
 * be asked is taken as having nothing: it cannot take the send either, and the send fails its own
 * way if it stays unreachable.
 *
 * A send whose request never left a page is not asked of the hub: nobody else can have it. The
 * ledger is read for it all the same, before it goes — and for every send again once the hub has
 * answered: the ledger is shared by the tabs of this browser, and a cancel made in another tab
 * while the hub was being asked stands here too.
 */
async function askBeforeReplaying(pipeline: SendPipeline, send: OutboxedSend, api: ApiClient, alive: () => boolean): Promise<void> {
    const { input } = send
    const { sessionId, localId } = input
    if (isSendAborted(sessionId, localId)) {
        dropRecovered(input)
        return
    }
    if (send.attemptedAt === undefined) {
        replaySend(pipeline, send)
        return
    }
    let state: Awaited<ReturnType<ApiClient['getQueuedState']>> | null = null
    try {
        state = await api.getQueuedState(sessionId, [localId])
    } catch {
        // Not answered: as the hub having nothing, see above.
    }
    // The page went, or the send is being seen to from somewhere else meanwhile.
    if (!alive() || spokenFor(pipeline, localId)) return
    if (listSends(sessionId).every((other) => other.input.localId !== localId)) return
    // Cancelled while the hub was being asked, in another tab of this browser.
    if (isSendAborted(sessionId, localId)) {
        dropRecovered(input)
        return
    }
    const hubHasIt = state !== null && (state.queuedLocalIds.includes(localId)
        || (state.indeterminateLocalIds ?? []).includes(localId)
        || state.invokedLocalMessages.some((message) => message.localId === localId))
    if (hubHasIt) {
        retireRecovered(input)
        return
    }
    if ((state?.cancelledBeforeArrivalLocalIds ?? []).includes(localId)) {
        dropRecovered(input)
        return
    }
    if (Date.now() - send.attemptedAt > SEND_REPLAY_MAX_AGE_MS) {
        // Too long after its request left to be sure that no one cancelled it on the way.
        const row = findMessageByLocalId(sessionId, localId)
        if (!row) appendOptimisticMessage(sessionId, createOptimisticMessage(input, 'failed'))
        else if (!(row.localId != null && typeof row.id === 'string' && row.id !== row.localId)) updateMessageStatus(sessionId, localId, 'failed')
        markSendFailed(sessionId, localId, '')
        return
    }
    replaySend(pipeline, send)
}

/**
 * Whether a send left a composer in this page. One replayed after a reload, or a retry, did not:
 * it was sent again from the outbox or from its row, and there may be no composer to hand it back to.
 */
function leftAComposer(input: SendMessageInput): boolean {
    return !input.draftWrites.some((write) => write.text === null)
}

/**
 * Stop the send of this local id.
 *
 * - `dropped`: it was typed behind another send in this page and never left this device.
 * - `dropped-again`: this attempt never left the device either, but it is a retry, or a send
 *   replayed after a reload: an earlier request of the message may be on its way to the hub. The
 *   cancel is remembered, and is the reconciler's to settle; it stays watched after the hub's
 *   answer for a row of it, since that request may land as a new one.
 * - `aborted`: its POST was on the wire, and no earlier request of the message may have reached
 *   the hub. The row goes at once; whether the hub was already holding the request is settled
 *   afterwards (useAbortedSendReconciler).
 * - `aborted-again`: the same, for a request sent again — a retry, or a send replayed after a
 *   reload — whether that request is on the wire or still waiting for it. An earlier request of
 *   the message may have reached the hub, and this one may still land there even once the hub's
 *   row is cancelled: its entry in the ledger of cancelled sends is the reconciler's to settle,
 *   whatever the hub answers for that row.
 * - `false`: there was no such send to stop.
 */
function stopSend(pipeline: SendPipeline, localId: string): 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false {
    const queuedIndex = pipeline.queued.findIndex((item) => item.localId === localId)
    if (queuedIndex !== -1) {
        const [queued] = pipeline.queued.splice(queuedIndex, 1)
        clearSendFailure(queued.sessionId, localId)
        removeOptimisticMessage(queued.sessionId, localId)
        forgetSend(queued.sessionId, localId)
        touch(pipeline)
        if (leftAComposer(queued)) {
            // Typed behind another send and not posted yet: nothing of it has left this device. Remembered
            // as never having left (see `neverLeft` in lib/abortedSends): a tab duplicated while it waited
            // here has a copy of it in its own outbox, and a page there must not send it.
            markSendAborted(queued.sessionId, localId, { neverLeft: true })
            return 'dropped'
        }
        // A retry, or a send replayed after a reload, waiting for the wire. This attempt never left
        // the device, but an earlier request of the message may be on its way to the hub — a lost
        // answer, with the hub still translating it — and would go out once it landed. Said as
        // `dropped` it would have been declared cancelled with nothing asked of the hub; the cancel
        // is remembered, and the row action tells the hub, as for one stopped on the wire.
        markSendAborted(queued.sessionId, localId, { again: true })
        return 'dropped-again'
    }
    // Handed to the mutation, request not out the door yet: the same cancel, and the request
    // goes out already aborted.
    const waiting = pipeline.starting.get(localId)
    const started = pipeline.inflight?.localId === localId ? pipeline.inflight
        : waiting ? { sessionId: waiting.sessionId, repeated: !leftAComposer(waiting) }
        : null
    if (!started) return false
    pipeline.userAborted.add(localId)
    // The row goes now. Aborting the request stops the wait here only; whether the hub was
    // already holding it is settled afterwards, and its echo cancelled if it turns up.
    clearSendFailure(started.sessionId, localId)
    removeOptimisticMessage(started.sessionId, localId)
    // From here the ledger of cancelled sends is what watches for a row the hub may still hold.
    forgetSend(started.sessionId, localId)
    // The abort is recorded once the row is gone. The ledger tells its readers as soon as it is
    // written, and a reconciler already mounted for the session would take the hub's row it still
    // saw for the landing of a request sent again: cancel it, and settle the entry too soon.
    markSendAborted(started.sessionId, localId, { again: started.repeated || undefined })
    pipeline.inflight?.controller.abort()
    return started.repeated ? 'aborted-again' : 'aborted'
}

export function useSendMessage(
    api: ApiClient | null,
    sessionId: string | null,
    options?: UseSendMessageOptions
): {
    // Returns the started mutation's attempt id, or false when the call was
    // rejected pre-mutation (no-api / no-session / pending) OR the async
    // resolveSessionId step threw. Async is required because inactive-session
    // resume happens before mutation.mutate(), and a sync `true` would let the
    // caller clear UI state (e.g. pendingSchedule) before knowing whether
    // resume succeeded — see SessionChat.handleSend.
    sendMessage: (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode?: MessageDeliveryMode,
    ) => Promise<SendMessageAcceptance | false>
    retryMessage: (localId: string) => boolean
    /**
     * The composer could not take a failed send's text back, because it holds a draft of the
     * user's: the message is kept in the thread as a failed row instead of being lost, to be
     * retried or edited from there. False when there was no such send to keep.
     */
    keepFailedSend: (localId: string) => boolean
    /**
     * The composer holds the text of a send that was handed back to it: the outbox, which kept it
     * as a failed one until then (so that a page reloaded in the meantime brings it back as its
     * failed row), lets go of it.
     */
    restoredHandedSend: (localId: string) => void
    /**
     * Stop the send of this local id.
     *
     * - `dropped`: it was typed behind another send and never left this device.
     * - `aborted`: its POST was on the wire. The row goes at once; whether the hub was already
     *   holding the request is settled afterwards (useAbortedSendReconciler).
     * - `aborted-again`: the same, for a request sent again (a retry, or a send replayed after a
     *   reload). It may still reach the hub once the hub's row is cancelled, so its entry in the
     *   ledger of cancelled sends is left to the reconciler.
     * - `false`: there was no such send to stop.
     */
    cancelSending: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false
    /** A POST is on the wire or a resume is running. */
    isSending: boolean
    /**
     * Whether the composer has to wait: a resume is running, or a POST is in
     * flight for a session that is not live. A live session never locks it
     * (see `isActive`).
     */
    isComposerLocked: boolean
} {
    const { haptic } = usePlatform()
    const [isResolving, setIsResolving] = useState(false)
    const resolveGuardRef = useRef(false)
    const isSessionThinkingRef = useRef(options?.isSessionThinking ?? false)
    isSessionThinkingRef.current = options?.isSessionThinking ?? false
    /**
     * Moved whenever this page sees the session with its agent idle. A session is "thinking" from
     * the moment a prompt is queued on it, by the hub's own grace, so its looking busy says nothing
     * about whether a turn was already running before a message arrived; whether the agent has been
     * seen idle since a request went out does (see `onMutate`).
     */
    const agentIdleEpochRef = useRef(0)
    const wasThinkingRef = useRef(isSessionThinkingRef.current)
    if (wasThinkingRef.current && !isSessionThinkingRef.current) agentIdleEpochRef.current += 1
    wasThinkingRef.current = isSessionThinkingRef.current
    const isActiveRef = useRef(options?.isActive ?? false)
    isActiveRef.current = options?.isActive === true
    const pipeline = pipelineFor(sessionId ?? NO_SESSION)
    // What the session has on its hands, whoever's page started it (see pipelineActivity).
    const activity = useSyncExternalStore(
        useCallback((listener) => {
            pipeline.listeners.add(listener)
            return () => {
                pipeline.listeners.delete(listener)
            }
        }, [pipeline]),
        useCallback(() => pipelineActivity(pipeline), [pipeline]),
        () => 0,
    )
    const onTheWire = (activity & ON_THE_WIRE) !== 0

    /**
     * What to call a message once the hub has it. "Queued" says it waits for a turn that was already
     * running when its request went out, decided from what was true then: the agent was busy, and the
     * page has not seen it idle since. Busy at the answer alone proves nothing, since the hub reports a
     * session as thinking from the moment this very message is queued on it (see `onMutate`).
     */
    const acceptedStatus = (context: { agentBusyWhenRequested?: boolean; agentIdleEpoch?: number } | undefined): 'queued' | 'sent' =>
        context?.agentBusyWhenRequested === true && context.agentIdleEpoch === agentIdleEpochRef.current ? 'queued' : 'sent'

    const mutation = useMutation({
        mutationFn: async (input: SendMessageInput) => {
            if (!api) {
                throw new Error('API unavailable')
            }
            // The pipeline of the session this send goes to. It is not always this page's: a send that
            // resumes an inactive session goes to the resumed one, and is recorded where that
            // session's page looks for it — for what is on the wire, and for what it settles.
            const pipeline = pipelineFor(input.sessionId)
            const controller = new AbortController()
            pipeline.inflight = { sessionId: input.sessionId, localId: input.localId, controller, repeated: !leftAComposer(input) }
            pipeline.starting.delete(input.localId)
            // Cancelled in the ticks between being handed over and its request starting.
            if (pipeline.userAborted.has(input.localId)) controller.abort()
            // Its request is leaving this page: a page that comes after a reload asks the hub what
            // became of it before sending it again (see askBeforeReplaying).
            markSendAttempted(input.sessionId, input.localId)
            try {
                await api.sendMessage(
                    input.sessionId,
                    input.text,
                    input.localId,
                    input.attachments,
                    input.scheduledAt,
                    input.deliveryMode,
                    { signal: controller.signal },
                )
            } finally {
                if (pipeline.inflight?.controller === controller) {
                    pipeline.inflight = null
                }
            }
        },
        onMutate: async () => ({
            // Whether to call the message "queued" once the hub has it is decided at the answer, from
            // what was true when the request went out: the agent was busy, and has not been seen
            // idle since. Busy at the answer alone proves nothing, since the hub reports a session
            // as thinking from the moment this very message is queued on it.
            agentBusyWhenRequested: isSessionThinkingRef.current,
            agentIdleEpoch: agentIdleEpochRef.current,
        }),
        onSuccess: (_, input, context) => {
            const pipeline = pipelineFor(input.sessionId)
            updateMessageStatus(input.sessionId, input.localId, acceptedStatus(context))
            haptic.notification('success')
            options?.onSuccess?.(input.sessionId, input.draftWrites)
            // The hub has the message now: it is no longer this device's to carry.
            forgetSend(input.sessionId, input.localId)
            // The wire is free; the next one typed behind this goes out once the agent has taken it.
            settleAfterPost(pipeline, input)
        },
        onError: (error, input, context) => {
            const pipeline = pipelineFor(input.sessionId)
            if (pipeline.userAborted.delete(input.localId)) {
                // The user cancelled this send: its row is gone and there is
                // nothing to restore or to report.
                settleAfterDrop(pipeline, input)
                return
            }
            // A page on its way out is told that what it had on the wire failed — the browser stops
            // the request (a TypeError: nothing came back, not even an answer) — and is still there
            // to hear it. That is the page going out with the send, not the send failing.
            if (pageIsGoingAway() && error instanceof TypeError) {
                settleAfterGoingAway(pipeline, input)
                return
            }
            // The hub echoed the row, or the agent already took it: the message is the hub's
            // whatever became of the answer, and it is no failure of the send. (Marked failed, the
            // row would have said "not sent" and offered a retry while the agent answered.)
            const row = findMessageByLocalId(input.sessionId, input.localId)
            if (row && (row.invokedAt != null || (row.localId != null && typeof row.id === 'string' && row.id !== row.localId))) {
                if (row.invokedAt == null) updateMessageStatus(input.sessionId, input.localId, acceptedStatus(context))
                forgetSend(input.sessionId, input.localId)
                settleAfterPost(pipeline, input)
                return
            }
            // These stay in the thread as a failed bubble, so the user retries
            // from the row:
            // - sends with attachments: the composer-restore path can only
            //   re-seat text + scheduledAt, not the uploaded attachment
            //   metadata. Removing the row would destroy the attachment
            //   preview AND leave the operator with no retry surface for it;
            // - sends to a live session: the composer is not locked while a
            //   POST is in flight, so it may hold the next message by now, and
            //   a restore would have to drop either that draft or this text.
            //   The one exception is the hub answering `session_inactive`: the
            //   row cannot be retried until the session is reopened, so that
            //   one goes back to the composer with the reopen affordance.
            // - a send to a session that was not live, whatever the hub or the
            //   network said: the composer is locked while its request is out,
            //   so it holds no next message, and the text goes back to it.
            //
            // Text goes back to a composer only when there is one to hand it
            // to: a page of the session it went to is mounted, or the page that
            // sent it still is, and the send left a composer in that page. One
            // sent from a page that has since been left has none, and stays as
            // a failed row; so does one that left no composer in this page (a
            // retry, or a send replayed after a reload): the route counts as
            // mounted while its composer is still to come, and were the page to
            // go again before it came, the text would be in neither place. And
            // a live send with others still behind it stays as a failed row
            // too, since they may be refused a moment later and their error
            // take the place of this one's before the composer has taken this
            // text.
            const lastOfItsSends = pipeline.queued.length === 0 && pipeline.posting.size <= 1
            const aPageToTakeIt = pipeline.mounts > 0 || (sentFrom.get(input)?.mounts ?? 0) > 0
            const toTheComposer = aPageToTakeIt && leftAComposer(input)
                && (!input.live || (isSessionInactiveError(error) && lastOfItsSends))
            if ((input.attachments && input.attachments.length > 0) || !toTheComposer) {
                updateMessageStatus(input.sessionId, input.localId, 'failed')
                // What the hub said, in its own words, without the envelope.
                const reason = error instanceof Error ? apiErrorMessage(error, error.message).trim() : ''
                if (reason) noteSendFailure(input.sessionId, input.localId, reason)
                // The row is the user's only copy now, and must be back after a reload. It may also
                // have gone meanwhile — the hub, asked on connecting about the page's rows, did not
                // know it yet — in which case it comes back here.
                if (findMessageByLocalId(input.sessionId, input.localId) === null) {
                    appendOptimisticMessage(input.sessionId, createOptimisticMessage(input, 'failed'))
                }
                markSendFailed(input.sessionId, input.localId, reason)
                // Should the hub echo the row after all, it waits as a message the hub took while the
                // agent was working does.
                if (acceptedStatus(context) === 'queued') failedWhileBusy.add(input.localId)
                haptic.notification('error')
                settleAfterDrop(pipeline, input)
                return
            }
            // The composer-restore path: drop the optimistic row from the
            // thread (otherwise the failed bubble would visually duplicate the
            // same text the composer is about to restore, and the operator
            // could stack a stale failed turn next to a fresh send) and hand
            // the text + scheduledAt + sessionId back so the route can put
            // both back into the composer keyed to the right session.
            removeOptimisticMessage(input.sessionId, input.localId)
            const reason = error instanceof Error ? apiErrorMessage(error, error.message).trim() : ''
            // The composer is given the text back, but does not have it yet: the route may be left, or
            // the page reloaded, before it does, and the text was in neither place then. So the send
            // stays in the outbox, as a failed one, until the composer is seen to hold it
            // (restoredHandedSend): a page mounted for the session before that brings it back as its
            // failed row. A composer that cannot take it keeps it as one (keepFailedSend).
            markSendFailed(input.sessionId, input.localId, reason)
            handedBack.set(input.localId, { input, reason })
            while (handedBack.size > HANDED_BACK_KEEP) {
                const oldest = handedBack.keys().next().value
                if (oldest === undefined) break
                handedBack.delete(oldest)
            }
            haptic.notification('error')
            // Told to the page that is there now, not to the one that sent it: that one may have
            // been left and opened again since, and only its successor can put the text back.
            pipeline.reportError?.({
                sessionId: input.sessionId,
                text: input.text,
                error,
                scheduledAt: input.scheduledAt ?? null,
                deliveryMode: input.deliveryMode,
                mutationStarted: true,
                localId: input.localId,
            })
            settleAfterDrop(pipeline, input)
        },
    })

    // Stable identities for sendMessage / retryMessage (they are props of the memoized
    // SessionChat): the route rebuilds the `options` object on every render and the
    // mutation result flips with isPending, so both are read through refs at call time.
    const optionsRef = useRef(options)
    optionsRef.current = options
    const mutationRef = useRef(mutation)
    mutationRef.current = mutation
    // Whoever mounts the session's page lends its mutation to the pipeline, and goes on lending it
    // after unmounting: a request's settlement is not tied to the page that started it.
    pipeline.mutate = (input) => mutationRef.current.mutate(input)
    pipeline.reportError = (info) => optionsRef.current?.onError?.(info)

    useEffect(() => {
        // A page of the session is mounted: there is a composer to hand a failed send back to.
        pipeline.mounts += 1
        return () => {
            pipeline.mounts -= 1
            // Leaving the page must not strand what was typed behind a slow send: it still goes out.
            // A message that waits only for the agent to take the one before it goes now; one that
            // waits for the wire still waits for it, since one request at a time is what keeps two
            // messages from reaching the agent as one (see SEND_ORDERING_GRACE_MS).
            releaseFront(pipeline)
        }
    }, [pipeline])

    // What a page before this one left unsent is not lost with it.
    useEffect(() => {
        if (!sessionId || !api) return
        let alive = true
        recoverSends(pipelineFor(sessionId), sessionId, api, () => alive)
        // The hub's echo of a row this device had marked failed reaches the window as any other change.
        const unsubscribe = subscribeMessageWindow(sessionId, () => rightEchoedFailedRows(sessionId))
        // Brought back as the browser kept it, after going out with a send on the wire: the page it
        // was is still here, with what it held in memory for the session. That is let go of, and
        // what the outbox carries is dealt with as by a page mounted afresh — the hub asked first
        // about the send whose request had left, then everything in the order it was typed.
        const cameBack = (event: PageTransitionEvent) => {
            if (!event.persisted || !alive) return
            const pipeline = pipelineFor(sessionId)
            if (!pipeline.leftOnTheWay) return
            pipeline.leftOnTheWay = false
            pipeline.queued.length = 0
            recoverSends(pipeline, sessionId, api, () => alive)
        }
        window.addEventListener('pageshow', cameBack)
        return () => {
            alive = false
            // A question still out holds the wire no longer: what was typed in this page goes out when
            // it is left, as it always did, and what was on its way waits in the outbox for the next page.
            if (pipeline.recovery !== null) {
                pipeline.recovery = null
                pump(pipeline)
            }
            unsubscribe()
            window.removeEventListener('pageshow', cameBack)
        }
    }, [sessionId, api])

    const sendMessage = useCallback(async (
        text: string,
        attachments?: AttachmentMetadata[],
        scheduledAt?: number | null,
        deliveryMode: MessageDeliveryMode = 'queue',
    ): Promise<SendMessageAcceptance | false> => {
        const options = optionsRef.current
        if (!api) {
            options?.onBlocked?.('no-api')
            haptic.notification('error')
            return false
        }
        if (!sessionId) {
            options?.onBlocked?.('no-session')
            haptic.notification('error')
            return false
        }
        const pipeline = pipelineFor(sessionId)
        const live = options?.isActive === true
        // A live session queues behind a POST in flight instead of being refused.
        if ((!live && pipelineIsBusy(pipeline)) || resolveGuardRef.current) {
            options?.onBlocked?.('pending')
            return false
        }
        if (outboxIsFull()) {
            // This page already carries as many sends as it keeps: failed rows, and ones on their way.
            // One more could only be carried by letting the oldest go, which may be a message the user
            // has no other copy of. The composer refuses a send while the page is full, before the
            // message leaves it (HappyComposer); this is the net under that, for a send that did not
            // come through the composer's own submit.
            options?.onBlocked?.('outbox-full')
            haptic.notification('error')
            return false
        }
        const localId = makeClientSideId('local')
        const createdAt = Date.now()
        let targetSessionId = sessionId
        let sendAttachments = attachments
        if (!live && options?.resolveSessionId) {
            resolveGuardRef.current = true
            setIsResolving(true)
            try {
                const resolved = await options.resolveSessionId(sessionId)
                targetSessionId = resolved.sessionId
                if (resolved.resumed) {
                    // Await draft transfer / navigation before the mutation so
                    // hidden inactive attachments move with the resumed id
                    // (including same-id PTY/Pi/Cursor resumes).
                    const resolution = await options.onSessionResolved?.(
                        targetSessionId,
                        { text, attachments },
                    )
                    if (resolution?.deferUntilDraftHydrated) {
                        // Target composer still needs to hydrate/re-upload files.
                        return false
                    }
                    if (resolution?.attachments) {
                        sendAttachments = resolution.attachments
                    }
                }
            } catch (error) {
                haptic.notification('error')
                console.error('Failed to resolve session before send:', error)
                // #918: surface the failure via onError so the route can render
                // an inline affordance instead of silently swallowing the
                // typed text.  This covers the "no resume target" branch
                // (inactiveSessionCanResume === false) and also any failure
                // from api.resumeSession itself.  The mutation never started
                // (no optimistic row to clean up); onError is the only
                // visibility hook the consumer has for this pre-mutation
                // path.  Key by the ORIGINAL sessionId because navigation
                // hasn't happened yet -- the operator is still on the
                // archived session's route.
                options?.onError?.({
                    sessionId,
                    text,
                    error,
                    scheduledAt: scheduledAt ?? null,
                    deliveryMode,
                    mutationStarted: false,
                    localId: null,
                })
                return false
            } finally {
                resolveGuardRef.current = false
                setIsResolving(false)
            }
        }
        // A send belongs to the session it goes to. One that resumes an inactive session under a
        // new id is ordered with that session's later sends, on the pipeline its page uses, and can
        // be stopped from there: this page lends its mutation to that pipeline until the other page
        // is there to lend its own.
        const target = pipelineFor(targetSessionId)
        if (target.mutate === null) target.mutate = (next) => mutationRef.current.mutate(next)
        if (target.reportError === null) target.reportError = (info) => optionsRef.current?.onError?.(info)
        const input: SendMessageInput = {
            sessionId: targetSessionId,
            text,
            localId,
            createdAt,
            attachments: sendAttachments,
            scheduledAt,
            deliveryMode,
            live,
            draftWrites: readDraftWrites(targetSessionId, sessionId),
        }
        sentFrom.set(input, pipeline)
        dispatchSend(target, input)
        return { attemptId: localId }
    }, [api, sessionId, haptic])

    const cancelSending = useCallback((localId: string): 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false => stopSend(pipeline, localId), [pipeline])

    const restoredHandedSend = useCallback((localId: string): void => letGoOfKeptSend(localId), [])
    const keepFailedSend = useCallback((localId: string): boolean => keepSendAsFailed(localId), [])

    const retryMessage = useCallback((localId: string): boolean => {
        const options = optionsRef.current
        if (!api) {
            options?.onBlocked?.('no-api')
            haptic.notification('error')
            return false
        }
        if (!sessionId) {
            options?.onBlocked?.('no-session')
            haptic.notification('error')
            return false
        }
        const live = options?.isActive === true
        if ((!live && pipelineIsBusy(pipeline)) || resolveGuardRef.current) {
            options?.onBlocked?.('pending')
            return false
        }

        const row = findMessageByLocalId(sessionId, localId)
        if (!row?.originalText) return false
        // A copy kept for an edit, with the original's fate still unknown from the hub: not yet.
        if (sendIsAwaitingCancel(sessionId, localId)) return false

        // A new attempt outruns an earlier cancel of this same row.
        pipeline.userAborted.delete(localId)
        updateMessageStatus(sessionId, localId, 'sending')
        // The failed row was in the thread; the retry stays there too, even while the agent is
        // working (it then says it is queued) instead of dropping into the queue panel.
        rememberInThread(sessionId, localId)
        dispatchSend(pipeline, {
            sessionId,
            text: row.originalText,
            localId,
            createdAt: row.createdAt,
            attachments: getMessageAttachments(row),
            scheduledAt: row.scheduledAt ?? null,
            deliveryMode: getRetryDeliveryMode(getMessageDeliveryMode(row)),
            live,
            // A retry's success clears no stored draft. What the draft stores hold when it goes is
            // not the message, which left the composer long before, but whatever the user is
            // writing now.
            draftWrites: [{ sessionId, text: null, attachments: null }],
        })
        return true
    }, [api, sessionId, haptic, pipeline])

    return {
        sendMessage,
        retryMessage,
        cancelSending,
        keepFailedSend,
        restoredHandedSend,
        isSending: onTheWire || isResolving,
        isComposerLocked: isResolving || (onTheWire && !isActiveRef.current),
    }
}
