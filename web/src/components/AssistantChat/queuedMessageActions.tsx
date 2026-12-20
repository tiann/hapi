import { useAui } from '@assistant-ui/react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { appendOptimisticMessage, removeOptimisticMessage } from '@/lib/message-window-store'
import { holdRowAsIndeterminate, useCancelQueuedMessage } from '@/hooks/mutations/useCancelQueuedMessage'
import { keepSendAsFailed, keepStoppedSend, letGoOfKeptSend, sendIsAwaitingCancel } from '@/hooks/mutations/useSendMessage'
import { forgetSendAborted, getAbortedSendWordsVersion, markSendAborted, noteAbortedSendWord, subscribeAbortedSendWords } from '@/lib/abortedSends'
import { clearSendFailure } from '@/lib/sendFailures'
import { forgetSend, listSends } from '@/lib/sendOutbox'
import { useSteerQueuedMessage } from '@/hooks/mutations/useSteerQueuedMessage'
import { useRetryIndeterminateMessage } from '@/hooks/mutations/useRetryIndeterminateMessage'
import { useTranslation } from '@/lib/use-translation'
import { useToast } from '@/lib/toast-context'
import type { PendingSchedule } from '@/components/AssistantChat/ScheduleTimePicker'
import {
    beginQueuedOperation,
    clearQueuedEditRecovery,
    endQueuedOperation,
    getQueuedEditRecovery,
    isQueuedOperationPending,
    saveQueuedEditRecovery,
    subscribeQueuedEditRecovery,
    subscribeQueuedOperation,
} from '@/lib/queued-edit-recovery'
import {
    computeCanCancel,
    computeEditPendingSchedule,
    getQueuedMessageEditText,
    getQueuedMessagePreview,
    pendingSchedulesEqual,
} from '@/lib/queuedMessageRules'

/** How long Edit waits for the hub's word on a send stopped on the wire. */
const EDIT_CONFIRM_WAIT_MS = 8_000

/**
 * The request's answer, or null if it fails or is not back in time. Not waited on for ever: a request
 * that hangs must not leave the rows of the chat without their actions.
 */
function settleWithin<T>(request: Promise<T> | undefined, waitMs: number): Promise<T | null> {
    if (!request) return Promise.resolve(null)
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), waitMs)
        request.then(
            (value) => { clearTimeout(timer); resolve(value) },
            () => { clearTimeout(timer); resolve(null) },
        )
    })
}

/**
 * What the user can do with one user row that has not reached the agent (or failed to).
 *
 * Each `can…` says whether that thing may be done right now. Edit and cancel are part of the row
 * and only wait on it; the others (steer, resolve an unknown outcome) exist only where
 * they apply.
 */
export type QueuedRowActions = {
    /** Its POST is still on this device's wire. */
    sending: boolean
    /** The hub refused it or the request failed: the row waits in the thread for a retry. */
    failed: boolean
    /**
     * The row is a copy kept for an edit of a send stopped on the wire, and the hub has not yet said that
     * its cancel stands: the original may still go out, so this is not to be sent again meanwhile. No
     * Retry and no Edit until it has.
     */
    awaitingCancel: boolean
    /** Cancelling a message the agent does not have yet: on the device while its POST is in flight, on the hub after. */
    canCancel: boolean
    cancel: () => void
    /** Removing a failed row. A row the hub may hold is cancelled with it. */
    canDismiss: boolean
    dismiss: () => void
    /** Taking the text back to edit it: cancel + restore for a waiting row, restore for a failed one. */
    canEdit: boolean
    edit: () => void
    canSteer: boolean
    steer: () => void
    steerPending: boolean
    /** A steer whose outcome is unknown and not still confirming: the row asks to be resolved. */
    needsResolution: boolean
    waitingForCompaction: boolean
    /** A steer is out and the agent has not confirmed it. */
    deliveryPending: boolean
    retryOutcome: () => void
    retryPending: boolean
}

export type QueuedMessageActions = {
    /** Computed when asked, from the row as it is now. */
    row: (msg: DecryptedMessage) => QueuedRowActions
}

const QueuedMessageActionsContext = createContext<QueuedMessageActions | null>(null)

/** Null outside a session (and in tests that render a row on its own). */
export function useOptionalQueuedMessageActions(): QueuedMessageActions | null {
    return useContext(QueuedMessageActionsContext)
}

function useQueuedMessageActions(input: {
    api: ApiClient | null
    sessionId: string
    compactionPendingMessageIds?: readonly string[]
    /** Current composer schedule, used only to guard an asynchronous edit restore. */
    pendingSchedule: PendingSchedule | null
    /** Monotonic per-session revision; schedule selections win over an async edit restore. */
    pendingScheduleRevision: number
    onEdit?: (params: { text: string; pendingSchedule: PendingSchedule | null }) => void
    canSteer?: boolean
    deliveryActive?: boolean
    onCancelSending?: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false
}): QueuedMessageActions {
    const { api, sessionId } = input
    const assistantApi = useAui()
    const cancelMutation = useCancelQueuedMessage(api)
    const steerMutation = useSteerQueuedMessage(api)
    const retryMutation = useRetryIndeterminateMessage(api)
    const { t } = useTranslation()
    const { addToast } = useToast()
    const mountedRef = useRef(true)
    const attemptedRecoveryIdsRef = useRef(new Set<string>())
    // Every input and mutation is read at call time: the value handed to the rows never changes
    // identity, so a row does not render again because another one was acted on.
    const inputRef = useRef(input)
    inputRef.current = input
    const cancelMutationRef = useRef(cancelMutation)
    cancelMutationRef.current = cancelMutation
    const steerMutationRef = useRef(steerMutation)
    steerMutationRef.current = steerMutation
    const retryMutationRef = useRef(retryMutation)
    retryMutationRef.current = retryMutation
    const tRef = useRef({ t, addToast })
    tRef.current = { t, addToast }

    const queuedOperationPending = useSyncExternalStore(
        useCallback((listener) => subscribeQueuedOperation(sessionId, listener), [sessionId]),
        useCallback(() => isQueuedOperationPending(sessionId), [sessionId]),
        () => false,
    )
    // Whether a failed row is a copy kept for an edit that may not be sent again yet depends on the hub
    // having said something of the original: when it first does, every row's actions are made anew.
    const abortedSendWordsVersion = useSyncExternalStore(subscribeAbortedSendWords, getAbortedSendWordsVersion, getAbortedSendWordsVersion)

    useEffect(() => {
        mountedRef.current = true
        return () => {
            mountedRef.current = false
        }
    }, [])

    const restoreQueuedEditRecovery = useCallback(() => {
        const recovery = getQueuedEditRecovery(sessionId)
        if (!recovery || attemptedRecoveryIdsRef.current.has(recovery.id)) return
        attemptedRecoveryIdsRef.current.add(recovery.id)

        const currentText = assistantApi.composer().getState().text
        // A new session starts at revision 0. Any schedule interaction, even
        // select-then-clear back to null, increments it and wins over recovery.
        const textCompatible = currentText === recovery.composerTextAtEdit
        const scheduleCompatible = inputRef.current.pendingScheduleRevision === 0
        if (!textCompatible || !scheduleCompatible) {
            if (mountedRef.current) {
                tRef.current.addToast({
                    title: tRef.current.t('queuedMessages.editCurrentDraftKept'),
                    body: '',
                    sessionId,
                    url: window.location.href,
                })
            }
            clearQueuedEditRecovery(sessionId)
            return
        }

        if (recovery.text) {
            assistantApi.composer().setText(recovery.text)
        }
        inputRef.current.onEdit?.({ text: recovery.text, pendingSchedule: recovery.pendingSchedule })
        clearQueuedEditRecovery(sessionId)
    }, [assistantApi, sessionId])

    useEffect(() => {
        let disposed = false
        let generation = 0
        const scheduledHandles = new Set<number>()
        const scheduleFrame = (callback: FrameRequestCallback): number => {
            if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(callback)
            return window.setTimeout(() => callback(Date.now()), 0)
        }
        const cancelFrame = (handle: number): void => {
            if (typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(handle)
            } else {
                window.clearTimeout(handle)
            }
        }
        const attemptAfterComposerDraft = () => {
            const attemptGeneration = ++generation
            const scheduleAttemptFrame = (callback: FrameRequestCallback) => {
                let handle = 0
                handle = scheduleFrame((timestamp) => {
                    scheduledHandles.delete(handle)
                    if (disposed || attemptGeneration !== generation) return
                    callback(timestamp)
                })
                scheduledHandles.add(handle)
            }
            scheduleAttemptFrame(() => {
                scheduleAttemptFrame(restoreQueuedEditRecovery)
            })
        }
        attemptAfterComposerDraft()
        const unsubscribe = subscribeQueuedEditRecovery(sessionId, attemptAfterComposerDraft)
        return () => {
            disposed = true
            generation++
            unsubscribe()
            for (const handle of scheduledHandles) {
                cancelFrame(handle)
            }
            scheduledHandles.clear()
        }
    }, [restoreQueuedEditRecovery, sessionId])

    const row = useCallback((msg: DecryptedMessage): QueuedRowActions => {
        const { compactionPendingMessageIds } = inputRef.current
        const { t: tNow, addToast: addToastNow } = tRef.current
        const cancel = cancelMutationRef.current
        const steer = steerMutationRef.current
        const retry = retryMutationRef.current
        const preview = getQueuedMessagePreview(msg)
        const editText = getQueuedMessageEditText(preview)
        const localId = msg.localId ?? msg.id
        const failed = msg.status === 'failed'
        // Read here for every row, anew each time the hub says its first word of a send (see below).
        const awaitingCancel = failed && sendIsAwaitingCancel(sessionId, localId)
        const sending = msg.status === 'sending'
        const hasLocalId = Boolean(msg.localId)
        const hasServerEcho = hasLocalId ? msg.id !== msg.localId : true

        const waitingForCompaction = msg.deliveryState === 'indeterminate'
            && compactionPendingMessageIds?.includes(localId) === true
        const deliveryPending = msg.deliveryPending === true && inputRef.current.deliveryActive === true
        const needsResolution = !failed && msg.deliveryState === 'indeterminate' && !deliveryPending
        const operationPending = cancel.isPending || queuedOperationPending || deliveryPending

        /** One queued operation per session at a time; a failed one has already put its row back. */
        const run = (request: () => Promise<unknown>) => {
            const token = beginQueuedOperation(sessionId)
            if (!token) return
            void request().catch(() => {
                // The mutation already put its row back and gave haptic feedback.
            }).finally(() => {
                endQueuedOperation(sessionId, token)
            })
        }

        /** Cancel = DELETE /sessions/:id/messages/:messageId with optimistic removal. The hub
         *  knows a row by its local id too, so this works before it has echoed the row.
         *  The outcome is said out loud, except `cancelled` when the cancel is only the first half
         *  of an edit (the text coming back is that one's result). */
        const requestCancel = (options: { announceCancelled: boolean }) => cancel.mutateAsync({
            sessionId,
            messageId: msg.id,
            localId,
            snapshot: msg,
        }).then((result) => {
            if (result.status === 'invoked') {
                // The agent took the message before the cancel arrived; the mutation put it back as sent.
                addToastNow({ title: tNow('queuedMessages.cancelTooLate'), body: '', sessionId, url: window.location.href })
            } else if (result.status === 'cancelled' && options.announceCancelled) {
                addToastNow({ title: tNow('queuedMessages.cancelled'), body: '', sessionId, url: window.location.href })
            }
            return result
        }, (error: unknown) => {
            // useCancelQueuedMessage put the row back; say why it is still there.
            addToastNow({
                title: tNow('queuedMessages.cancelFailed'),
                body: error instanceof Error ? error.message : '',
                sessionId,
                url: window.location.href,
            })
            throw error
        })

        /**
         * Tells the hub at once of a send stopped on the wire whose row it has not echoed, by local id, and
         * does not wait for the answer. A row the hub holds is dropped where it stands, and a hub that
         * remembers the cancel does not take the message in if its request lands later — which it can do
         * within moments. Left to the reconciler's first question, the request could be stored first, and
         * taken by a free agent before anything asked. Whether the hub heard is the reconciler's to settle,
         * as ever: the ledger keeps the cancel.
         */
        const tellTheHubOf = (stopped: string) => {
            const hub = inputRef.current.api
            if (!hub) return
            void hub.cancelMessage(sessionId, stopped, { automatic: true }).catch(() => {
                // Not answered: the reconciler asks about it.
            })
        }

        /**
         * The hub has answered for the row of a send stopped on this device. A request sent once is
         * over with that. One sent again — a retry, or a send replayed after a reload — is not:
         * another request of the message may land as a new row once this one is gone, so its entry
         * stays for the reconciler to go on cancelling what turns up. What the hub said of the row is
         * kept with it, not to be told again as news.
         */
        const answeredFor = (stopped: 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false, result: { status: string }) => {
            if (stopped === 'aborted') {
                forgetSendAborted(sessionId, localId)
            } else if (stopped === 'aborted-again' || stopped === 'dropped-again') {
                if (result.status === 'cancelled') noteAbortedSendWord(sessionId, localId, 'cancelled')
                else if (result.status === 'invoked') noteAbortedSendWord(sessionId, localId, 'taken')
            }        }

        // Before the hub echoes the row a DELETE would find nothing while the POST could
        // still land, so the only way to stop it is on this device.
        const canStopSend = sending && !hasServerEcho && !operationPending && Boolean(inputRef.current.onCancelSending)
        const canCancel = !failed && (canStopSend || computeCanCancel({ id: msg.id, localId: msg.localId, isPending: operationPending }))
        const cancelRow = () => {
            if (!canCancel) return
            // An attempt of this message still on this device is stopped first, whatever the hub
            // holds of it: a retry waiting for the wire would otherwise go out after the cancel
            // was confirmed.
            const stopped = inputRef.current.onCancelSending?.(localId) ?? false
            if (!hasServerEcho) {
                // The hub has not echoed a row yet, so there is no row of it to cancel here.
                if (stopped === 'aborted' || stopped === 'aborted-again' || stopped === 'dropped-again') {
                    // It was on the wire, or it repeats a request that may be on it, so the hub may
                    // still be holding that request, or about to: it is told at once, and
                    // useAbortedSendReconciler settles it and says how it went.
                    tellTheHubOf(localId)
                    return
                }
                if (stopped === 'dropped') {
                    // It never left this device: that is the whole of it.
                    addToastNow({ title: tNow('queuedMessages.cancelled'), body: '', sessionId, url: window.location.href })
                    return
                }
                // The request settled a breath ago between the tap and here: nothing to stop, and
                // the hub is asked (it knows a row by its local id too).
            }
            // The hub holds a row of this message, an earlier attempt's or this one's.
            run(() => requestCancel({ announceCancelled: true }).then((result) => {
                // The request was stopped here though the hub already had the row, and the hub has
                // now answered for it: over, for a request sent once; watched on, for one sent again.
                answeredFor(stopped, result)
            }, () => {
                // Not answered: the reconciler keeps asking, since the send is still in its ledger.
            }))
        }

        // A failed row is this device's to remove. The request may have failed after the hub
        // committed it, though, so a row the hub echoed is cancelled, and one it may still be
        // holding is remembered so that its echo is cancelled when it turns up.
        const removeFailedRow = () => {
            clearSendFailure(sessionId, localId)
            removeOptimisticMessage(sessionId, localId)
            // A failed row is the user's only copy of its message, and is brought back by a reload
            // for as long as it is in the outbox (lib/sendOutbox): dropped here, it is out of it.
            // Retried before? Another request of it may be on its way, as for one sent again
            // (the outbox holds the send as it left the composer: a retry or a replay carries no text).
            const again = listSends(sessionId).some((send) => send.input.localId === localId
                && send.input.draftWrites.some((write) => write.text === null))
            forgetSend(sessionId, localId)
            if (!hasServerEcho) {
                markSendAborted(sessionId, localId, again ? { again: true } : {})
                // The request may have failed after all on the way, and be about to land: the hub is told at once.
                tellTheHubOf(localId)
            }
        }
        const canDismiss = failed && !operationPending
        const dismiss = () => {
            if (!canDismiss) return
            if (hasServerEcho) {
                run(() => requestCancel({ announceCancelled: false }).then((result) => {
                    if (result.status === 'cancelled') forgetSend(sessionId, localId)
                }))
                return
            }
            removeFailedRow()
        }

        /**
         * Whether the composer holds nothing of a follow-up: no text, no file, no schedule. A file or a
         * schedule picked for the next message is the user's as much as a draft typed into it.
         */
        const composerIsEmpty = () => {
            if (!mountedRef.current) return true
            const state = assistantApi.composer().getState()
            return state.text === '' && (state.attachments?.length ?? 0) === 0 && inputRef.current.pendingSchedule === null
        }

        const handleEdit = async () => {
            if (!canEdit) return
            if (canStopSend) {
                // The text goes back only into an empty composer, as for a failed row. The composer
                // is free while a send is on its way, so by now it may hold the next message, and a
                // draft there is the user's. The message is left on its way; its cancel stops it.
                if (!composerIsEmpty()) {
                    if (mountedRef.current) {
                        addToastNow({ title: tNow('queuedMessages.editDraftKept'), body: '', sessionId, url: window.location.href })
                    }
                    return
                }
                const stoppedHere = inputRef.current.onCancelSending?.(localId)
                const handBack = () => {
                    // Looked at again after the wait: a draft typed meanwhile is the user's.
                    if (!composerIsEmpty()) {
                        addToastNow({ title: tNow('queuedMessages.editDraftKept'), body: '', sessionId, url: window.location.href })
                        return
                    }
                    if (editText) assistantApi.composer().setText(editText)
                    inputRef.current.onEdit?.({ text: editText, pendingSchedule: computeEditPendingSchedule(msg.scheduledAt, Date.now()) })
                }
                if (stoppedHere === 'dropped') {
                    // Typed behind another send and never posted: it is nowhere but here.
                    handBack()
                    return
                }
                if (stoppedHere) {
                    // The request is stopped here, and its row is gone. What the hub may still hold of
                    // it is asked of the hub now, by local id, and the text is handed back on its word:
                    // stored there before the cancel arrived, and taken by the agent before anything
                    // asked, the message is on its way to the agent, and its text handed back now would
                    // send it a second time.
                    //
                    // Until the composer has the text, the message needs a home: it is kept as one that
                    // has not gone (useSendMessage's keepStoppedSend), and let go of when the composer
                    // takes it, or kept as its failed row when nobody can — the composer holds a draft
                    // typed meanwhile, or the chat was left — or when the hub has not said the cancel
                    // stands: not answered, the original request may still reach the agent, and the
                    // text handed back would be sent beside it.
                    const keptAs = keepStoppedSend(sessionId, localId, msg)
                    const keepIt = (word: string) => {
                        if (keptAs) keepSendAsFailed(keptAs)
                        if (mountedRef.current) {
                            addToastNow({ title: tNow(word), body: '', sessionId, url: window.location.href })
                        }
                    }
                    const token = beginQueuedOperation(sessionId)
                    if (!token) {
                        keepIt('queuedMessages.editKeptAsUnsent')
                        return
                    }
                    let answer: Awaited<ReturnType<ApiClient['cancelMessage']>> | null = null
                    try {
                        answer = await settleWithin(inputRef.current.api?.cancelMessage(sessionId, localId, { automatic: true }), EDIT_CONFIRM_WAIT_MS)
                    } finally {
                        endQueuedOperation(sessionId, token)
                    }
                    if (answer?.status === 'invoked') {
                        // The agent took it before the cancel could matter: a sent message. Its row says so
                        // in the thread — the notice of its being taken may have come while the row was gone.
                        if (keptAs) letGoOfKeptSend(keptAs)
                        const taken = answer.message
                        if (taken) {
                            appendOptimisticMessage(sessionId, {
                                id: taken.id, seq: taken.seq, localId: taken.localId, content: taken.content,
                                createdAt: taken.createdAt, invokedAt: taken.invokedAt, status: 'sent',
                            })
                        }
                        if (mountedRef.current) {
                            addToastNow({ title: tNow('queuedMessages.editAlreadyInvoked'), body: '', sessionId, url: window.location.href })
                        }
                        return
                    }
                    if (answer?.status === 'busy') {
                        // The hub holds a row of it whose delivery it cannot make out: the row is put back
                        // as it stands, one whose outcome is unknown and the user's to resolve, as Cancel does.
                        if (keptAs) letGoOfKeptSend(keptAs)
                        await holdRowAsIndeterminate(inputRef.current.api ?? null, { sessionId, localId, snapshot: msg })
                        if (mountedRef.current) {
                            addToastNow({ title: tNow('queuedMessages.editBusyNotRestored'), body: '', sessionId, url: window.location.href })
                        }
                        return
                    }
                    if (answer?.status !== 'cancelled') {
                        keepIt('queuedMessages.editNotReachedKept')
                        return
                    }
                    // The hub says the cancel stands. Kept as a not-sent row, the copy may be sent again or
                    // edited at once: said with the word, so that the row knows it.
                    if (!mountedRef.current || !composerIsEmpty()) {
                        noteAbortedSendWord(sessionId, localId, 'accepted')
                        keepIt('queuedMessages.editKeptAsUnsent')
                        return
                    }
                    handBack()
                    if (keptAs) letGoOfKeptSend(keptAs)
                    return
                }
            }
            if (failed) {
                // The text only goes back into an empty composer: a draft already there is the user's.
                if (!composerIsEmpty()) {
                    addToastNow({ title: tNow('queuedMessages.editDraftKept'), body: '', sessionId, url: window.location.href })
                    return
                }
                const restore = () => {
                    if (composerIsEmpty() && editText) assistantApi.composer().setText(editText)
                    inputRef.current.onEdit?.({ text: editText, pendingSchedule: computeEditPendingSchedule(msg.scheduledAt, Date.now()) })
                }
                if (hasServerEcho) {
                    // The hub echoed this row, so the request was committed after all: it has to go
                    // there first, or the edited message would be sent twice.
                    const token = beginQueuedOperation(sessionId)
                    if (!token) return
                    try {
                        // A retry of this message may be waiting on this device behind another send,
                        // or be back on the wire. It is stopped first, as Cancel does: left waiting,
                        // it would go out after the hub's row is gone.
                        const stopped = inputRef.current.onCancelSending?.(localId) ?? false
                        if (stopped === 'aborted' || stopped === 'aborted-again') {
                            // It was on the wire. What the hub may still be holding of it is
                            // settled by useAbortedSendReconciler, which says how it went; nothing
                            // is handed back here meanwhile.
                            return
                        }
                        const result = await requestCancel({ announceCancelled: false })
                        // A retry that was only waiting here never left this device; what the hub says
                        // of the row is kept with its remembered cancel, which goes on watching. Without
                        // an answer the entry stays as it is, and the reconciler asks on.
                        answeredFor(stopped, result)
                        // Only a message the hub confirms cancelled is handed back. One the agent
                        // already took is not, nor one the hub could not cancel: it may still go
                        // out, and the text in the composer would send it twice.
                        if (result.status === 'invoked') {
                            if (mountedRef.current) {
                                addToastNow({ title: tNow('queuedMessages.editAlreadyInvoked'), body: '', sessionId, url: window.location.href })
                            }
                            return
                        }
                        if (result.status === 'busy') {
                            if (mountedRef.current) {
                                addToastNow({ title: tNow('queuedMessages.editBusyNotRestored'), body: '', sessionId, url: window.location.href })
                            }
                            return
                        }
                        forgetSend(sessionId, localId)
                        restore()
                    } catch {
                        // useCancelQueuedMessage put the row back: nothing is handed to the composer.
                    } finally {
                        endQueuedOperation(sessionId, token)
                    }
                    return
                }
                removeFailedRow()
                restore()
                return
            }
            // Edit = cancel + restore composer (text + schedule).
            // Works the same for immediate-queued and future-scheduled messages.
            const restoredPendingSchedule = computeEditPendingSchedule(msg.scheduledAt, Date.now())
            // The cancel request is asynchronous. Keep the exact composer text from the
            // click so a newer draft or schedule is never replaced when success arrives.
            const composerTextAtEdit = assistantApi.composer().getState().text
            const { pendingSchedule: pendingScheduleAtEdit, pendingScheduleRevision: pendingScheduleRevisionAtEdit } = inputRef.current
            const token = beginQueuedOperation(sessionId)
            if (!token) return

            try {
                // A retry of this message may be waiting on this device behind another send: its first
                // request failed after all, and the hub's echo of it has turned up since. It is stopped
                // first, as Cancel does — left waiting, it would go out once the hub's row is gone, and
                // send the original again beside the text handed back here. A request back on the wire is
                // stopped too: its abort is remembered until the hub has answered for the row — unless it
                // was a request sent again, which may still land after that, as a new row: its remembered
                // cancel goes on watching. For a request sent once, the hub's answer for the row is the end.
                const stopped = inputRef.current.onCancelSending?.(localId) ?? false
                const result = await requestCancel({ announceCancelled: false }).then((answered) => {
                    answeredFor(stopped, answered)
                    return answered
                })
                // Race guard: if the agent already consumed this message, skip prefill
                // and inform the user so they aren't confused by the row disappearing.
                // A 'busy' cancel means the row is inside an async steer / live
                // dispatch — it was NOT cancelled. Never prefill (the
                // instruction may still be delivered; prefilling invites a duplicate send).
                // Cancel still force-dismisses an already-indeterminate row (#1839);
                // Edit clears the stuck chip but waits for a confirmed cancel before
                // restoring composer text.
                if (result.status === 'busy') {
                    if (msg.deliveryState === 'indeterminate' && mountedRef.current) {
                        addToastNow({
                            title: tNow('queuedMessages.editBusyNotRestored'),
                            body: '',
                            sessionId,
                            url: window.location.href,
                        })
                    }
                    return
                }
                if (result.status === 'invoked') {
                    if (mountedRef.current) {
                        addToastNow({
                            title: tNow('queuedMessages.editAlreadyInvoked'),
                            body: '',
                            sessionId,
                            url: window.location.href,
                        })
                    }
                    return
                }

                const currentText = mountedRef.current
                    ? assistantApi.composer().getState().text
                    : composerTextAtEdit
                const composerChanged = currentText !== composerTextAtEdit
                const scheduleChanged = inputRef.current.pendingScheduleRevision !== pendingScheduleRevisionAtEdit
                    || !pendingSchedulesEqual(inputRef.current.pendingSchedule, pendingScheduleAtEdit)
                // Restore text and schedule as one unit. If either changed while the
                // cancel was pending, the user's newer composer state wins.
                if (composerChanged || scheduleChanged) {
                    if (mountedRef.current) {
                        addToastNow({
                            title: tNow('queuedMessages.editCurrentDraftKept'),
                            body: '',
                            sessionId,
                            url: window.location.href,
                        })
                    }
                    return
                }
                if (!mountedRef.current) {
                    // The original composer is gone. Persist both values and notify a
                    // same-session remount so the result is not lost or delayed until a
                    // later navigation cycle.
                    saveQueuedEditRecovery(sessionId, {
                        text: editText,
                        pendingSchedule: restoredPendingSchedule,
                        composerTextAtEdit,
                        pendingScheduleAtEdit,
                    })
                    return
                }
                if (editText) {
                    assistantApi.composer().setText(editText)
                }
                inputRef.current.onEdit?.({ text: editText, pendingSchedule: restoredPendingSchedule })
            } catch {
                // useCancelQueuedMessage restores the optimistic row and gives haptic feedback.
            } finally {
                endQueuedOperation(sessionId, token)
            }
        }


        // A send still on this device carries its files only in the request that is out for it, and
        // a failed one keeps them only for a retry; handed back to the composer, only its text could
        // follow. So neither is offered for editing while it carries attachments: the one can be
        // cancelled and sent again, the other retried with its files.
        const keepsItsFiles = preview.attachmentNames.length > 0 && (canStopSend || failed)
        const canEdit = failed ? (canDismiss && !keepsItsFiles && !awaitingCancel) : (canCancel && !keepsItsFiles)

        // Steer delivers this message into the active Pi turn. Gated
        // on the same server-echo + no-pending-op conditions as
        // Edit/Cancel, and never offered for future-scheduled rows
        // (the hub rejects those).
        const canSteerRow = Boolean(
            inputRef.current.canSteer
            && !failed
            && msg.deliveryState !== 'indeterminate'
            && msg.scheduledAt == null
            && computeCanCancel({ id: msg.id, localId: msg.localId, isPending: operationPending })
        )
        const steerPending = steer.isPending
            && steer.variables?.sessionId === sessionId
            && steer.variables.messageId === msg.id


        const retryPending = retry.isPending && retry.variables?.messageId === msg.id

        return {
            sending,
            failed,
            awaitingCancel,
            canCancel,
            cancel: cancelRow,
            canDismiss,
            dismiss,
            canEdit,
            edit: () => { void handleEdit() },
            canSteer: canSteerRow,
            steer: () => run(() => steer.mutateAsync({ sessionId, messageId: msg.id })),
            steerPending,
            needsResolution,
            waitingForCompaction,
            deliveryPending,
            retryOutcome: () => run(() => retry.mutateAsync({ sessionId, messageId: msg.id })),
            retryPending,
        }
    }, [assistantApi, sessionId, queuedOperationPending, abortedSendWordsVersion])

    // The function itself is the same object from mount to unmount; it changes only when a
    // queued operation starts or ends, which is what its flags depend on.
    return useMemo<QueuedMessageActions>(() => ({ row }), [row])
}

export function QueuedMessageActionsProvider(props: {
    api: ApiClient | null
    sessionId: string
    children: ReactNode
    compactionPendingMessageIds?: readonly string[]
    pendingSchedule: PendingSchedule | null
    pendingScheduleRevision: number
    onEdit?: (params: { text: string; pendingSchedule: PendingSchedule | null }) => void
    canSteer?: boolean
    deliveryActive?: boolean
    onCancelSending?: (localId: string) => 'dropped' | 'dropped-again' | 'aborted' | 'aborted-again' | false
}) {
    const { children, ...input } = props
    const actions = useQueuedMessageActions(input)
    return (
        <QueuedMessageActionsContext.Provider value={actions}>
            {children}
        </QueuedMessageActionsContext.Provider>
    )
}
