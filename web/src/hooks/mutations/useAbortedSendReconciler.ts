import { useEffect, useRef } from 'react'
import type { ApiClient } from '@/api/client'
import type { DecryptedMessage } from '@/types/api'
import { forgetSendAborted, isSendAborted, listAbortedSends, noteAbortedSendWord, subscribeAbortedSends, takeExpiredAbortedSends } from '@/lib/abortedSends'
import type { AbortedSend, AbortedSendWord } from '@/lib/abortedSends'
import { getMessageWindowState, removeOptimisticMessage, subscribeMessageWindow } from '@/lib/message-window-store'
import { useCancelQueuedMessage } from '@/hooks/mutations/useCancelQueuedMessage'
import { dropKeptCopiesOf } from '@/hooks/mutations/useSendMessage'
import { useToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'

/**
 * How long after a cancel in flight before the hub is asked outright whether it has the message.
 * By then a request that was going to arrive has.
 */
export const ABORTED_SEND_PROBE_DELAY_MS = 1_500

/**
 * How long before the hub is asked again about a send it said it did not have; the last wait repeats.
 *
 * "Nothing" is the hub's first word, not its last: it may still be working on the request — it
 * translates some prompts before it has a row, one translation at a time per session, each with
 * the provider's timeout — and a chat the user has left gets no echo, since only the open session's
 * stream carries its messages. So it is asked until the entry is settled or too old to matter.
 */
export const ABORTED_SEND_PROBE_AGAIN_MS: readonly number[] = [4_000, 10_000, 30_000, 60_000]

type Notice =
    | 'queuedMessages.cancelled'
    | 'queuedMessages.cancelPending'
    | 'queuedMessages.cancelTooLate'
    | 'queuedMessages.cancelFailed'
    | 'queuedMessages.cancelNotReached'
    | 'queuedMessages.cancelUnconfirmed'

function findRowByLocalId(sessionId: string, localId: string): DecryptedMessage | null {
    for (const message of getMessageWindowState(sessionId).messages) {
        if (message.localId === localId) return message
    }
    return null
}

/**
 * Settles the sends the user cancelled while their POST was in flight (see lib/abortedSends).
 *
 * Stopping the request cannot recall what the hub may already hold, so the cancel is not a fact
 * until the hub has answered for it. Three ways that answer comes, whichever first:
 *
 *  - the hub's row turns up in the window: still waiting for the agent, it is cancelled for real;
 *    already taken, the message was sent after all;
 *  - the hub is asked by local id (after a pause, and again for what a reload left behind), and
 *    asked again when it had nothing of the message yet or its cancel was not answered: this
 *    catches a row whose echo never reached this page, or reached it late. Asked when the hub has
 *    nothing of it, the page tells the hub of the cancel as well: on a hub that remembers cancels,
 *    a request of the message landing afterwards is not taken in;
 *  - the hub does not answer for it in ten minutes: the entry is dropped, and the user is told the
 *    cancel was never confirmed. The hub's having nothing of the message is not an answer: it is
 *    told as what it is, and stands as cancelled only once the hub has taken the cancel.
 *
 * Every request made here is the page's own, not the user's hand: it is marked so (see
 * `cancelMessage`), and the hub leaves a row it cannot make out alone for the user to resolve.
 * When such a request does not reach the hub at all, the entry stays and the asking goes on, each
 * try after a longer wait.
 *
 * A message that had been sent more than once — a retry, or a send replayed after a reload — is
 * watched for as long as its entry lasts: the hub translates a prompt before it takes it as the same
 * message, so one more request of it can be on its way, or already there and not yet a row, when the
 * earlier one's row is cancelled. The hub's answer for that row is told, and the entry stays; a row
 * of the message that turns up afterwards is cancelled too, without another word.
 *
 * Either way the user is told how it went, because a cancelled message that still goes out is the
 * one failure they cannot see for themselves. The same news is told once; other news is told: when
 * the hub first has nothing of a message and its echo then shows the agent took it, the earlier
 * word was the hub's first, and the user hears that the message went out after all.
 *
 * Mount one for the open session and for every session that still has a send to settle
 * (AbortedSendReconciler), so leaving a chat does not leave its cancelled send unwatched.
 */
export type AbortedSendProbeTiming = {
    /** How long after a cancel before the hub is first asked. */
    probeDelayMs?: number
    /** How long before it is asked again about a send it said it did not have; the last wait repeats. */
    probeAgainMs?: readonly number[]
}

export function useAbortedSendReconciler(
    api: ApiClient | null,
    sessionId: string | null,
    options: AbortedSendProbeTiming = {},
): void {
    const probeDelayMs = options.probeDelayMs ?? ABORTED_SEND_PROBE_DELAY_MS
    // Read through a ref: a caller that builds the array while rendering must not restart this each time.
    const probeAgainMsRef = useRef(options.probeAgainMs ?? ABORTED_SEND_PROBE_AGAIN_MS)
    probeAgainMsRef.current = options.probeAgainMs ?? ABORTED_SEND_PROBE_AGAIN_MS
    const cancelMutation = useCancelQueuedMessage(api)
    const cancelMutationRef = useRef(cancelMutation)
    cancelMutationRef.current = cancelMutation
    const { addToast } = useToast()
    const { t } = useTranslation()
    const wording = useRef({ addToast, t })
    wording.current = { addToast, t }

    useEffect(() => {
        if (!sessionId || !api) return
        let disposed = false
        let probeTimer: ReturnType<typeof setTimeout> | null = null
        /** Local ids with a request on the wire, so a second notification does not repeat it. */
        const cancelling = new Set<string>()
        /**
         * Sends whose row the page could not get cancelled: the request did not reach the hub, which put
         * the row back in the window. Asked for from the window again, it would be asked for at once, as
         * often as the request fails: the questions below go on asking for it, each after a longer wait.
         */
        const unreachable = new Set<string>()
        /** What the user was told of each send, so the same news is told once. */
        const told = new Map<string, Set<Notice>>()
        /** Probes in a row that the hub did not answer; the next one waits longer. */
        let unansweredProbes = 0
        /** Probes made at the slow pace since the last one at the usual pace: each waits longer than the one before. */
        let slowProbes = 0

        const say = (key: Notice, localId: string) => {
            let said = told.get(localId)
            if (!said) told.set(localId, (said = new Set()))
            if (said.has(key)) return
            said.add(key)
            wording.current.addToast({ title: wording.current.t(key), body: '', sessionId, url: window.location.href })
        }
        const stillAborted = (localId: string) => !disposed && isSendAborted(sessionId, localId)
        /**
         * The sends of this session the hub can be asked about. Left out are the ones that never left the
         * device, remembered only so that a copy in another tab is not sent: there is nothing to ask, and
         * they do not keep the asking going.
         */
        const toAskOf = () => listAbortedSends(sessionId).filter((entry) => entry.neverLeft !== true)

        /**
         * An entry grew too old. Unless the hub answered for it — took its cancel, or said how a row
         * of it went — the user is told the cancel was never confirmed: the hub's having nothing of
         * the message, over and over, does not make the cancel so.
         */
        const reportExpired = () => {
            for (const entry of takeExpiredAbortedSends(sessionId)) {
                if (entry.word !== undefined) continue
                say('queuedMessages.cancelUnconfirmed', entry.localId)
            }
        }

        /**
         * The hub answered for a row of the send: told how it went, once. A message sent once is over
         * with that. One sent again is not — another request of it may land as a new row — so its
         * entry stays, with what was said of the row kept with it, and it is not told again as news.
         */
        const rowAnswered = (localId: string, entry: AbortedSend | undefined, result: { status: string }) => {
            const word: AbortedSendWord | null = result.status === 'invoked' ? 'taken' : result.status === 'cancelled' ? 'cancelled' : null
            if (word === null) {
                // The hub could not cancel it: the row is back for the user to see, with its cancel.
                say('queuedMessages.cancelFailed', localId)
                forgetSendAborted(sessionId, localId)
                return
            }
            if (word === 'taken') dropKeptCopiesOf(sessionId, localId)
            if (word !== entry?.word) say(word === 'taken' ? 'queuedMessages.cancelTooLate' : 'queuedMessages.cancelled', localId)
            if (entry?.again) noteAbortedSendWord(sessionId, localId, word)
            else forgetSendAborted(sessionId, localId)
        }

        /** The hub's row is in the window: cancel it through the mutation, which also puts the window right. */
        const cancelWindowRow = (localId: string, row: DecryptedMessage, entry: AbortedSend) => {
            cancelling.add(localId)
            cancelMutationRef.current.mutateAsync({ sessionId, messageId: row.id, localId, snapshot: row, automatic: true })
                .then((result) => {
                    unreachable.delete(localId)
                    if (!isSendAborted(sessionId, localId)) return
                    // `cancelled` leaves the row gone. Any other answer put a row back (taken by the
                    // agent, or an outcome still unresolved), and that row is the user's to see.
                    rowAnswered(localId, entry, result)
                }, () => {
                    // The request did not reach the hub. What became of the message is not known, so the
                    // entry stays, and the questions below go on asking for it, each after a longer wait.
                    unreachable.add(localId)
                    say('queuedMessages.cancelNotReached', localId)
                    scheduleAgain()
                })
                .finally(() => cancelling.delete(localId))
        }

        const reconcile = () => {
            if (disposed) return
            reportExpired()
            for (const entry of toAskOf()) {
                const localId = entry.localId
                if (cancelling.has(localId) || unreachable.has(localId)) continue
                const row = findRowByLocalId(sessionId, localId)
                // No row yet, or still the device's own copy: the hub's answer is the probe's to get.
                if (!row || row.id === localId) continue
                if (row.invokedAt != null) {
                    // Taken before the cancel could matter: it is a sent message like any other. Of a
                    // message sent again, one more request may still land: the entry goes on watching.
                    // A copy kept for an edit of it goes with that: the message went out after all.
                    dropKeptCopiesOf(sessionId, localId)
                    if (entry.word !== 'taken') say('queuedMessages.cancelTooLate', localId)
                    if (entry.again) noteAbortedSendWord(sessionId, localId, 'taken')
                    else forgetSendAborted(sessionId, localId)
                    continue
                }
                cancelWindowRow(localId, row, entry)
            }
        }

        /** Asks the hub, by local id, about every send still waiting for an answer. */
        const probe = async () => {
            const entries = toAskOf()
            const localIds = entries.map((entry) => entry.localId).filter((localId) => !cancelling.has(localId))
            reportExpired()
            if (localIds.length === 0) {
                // Every entry still here is having its cancel asked of the hub right now. That request
                // can hang, and fail once this pass is over: what became of it is asked about again all the same.
                if (!disposed && toAskOf().length > 0) scheduleAgain()
                return
            }
            let state: Awaited<ReturnType<ApiClient['getQueuedState']>>
            try {
                const answer = await api.getQueuedState(sessionId, localIds)
                if (!answer || !Array.isArray(answer.invokedLocalMessages) || !Array.isArray(answer.queuedLocalIds)) {
                    throw new Error('the hub did not say which of these messages it has')
                }
                state = answer
            } catch {
                // Not answered. The question stands: asked again soon, each time after a longer
                // wait, and then at the slow pace for as long as the entry lasts. The user is told,
                // once for each send, that the server could not be reached: a cancel tapped while
                // the line is down would otherwise go without a word until the hub answered.
                for (const localId of localIds) say('queuedMessages.cancelNotReached', localId)
                if (unansweredProbes < 3) scheduleProbe(probeDelayMs * 4 ** unansweredProbes)
                else scheduleAgain()
                unansweredProbes += 1
                return
            }
            unansweredProbes = 0
            if (disposed) return
            for (const localId of localIds) {
                if (!stillAborted(localId) || cancelling.has(localId)) continue
                const entry = entries.find((candidate) => candidate.localId === localId)
                const taken = state.invokedLocalMessages.some((message) => message.localId === localId)
                if (taken) {
                    // Taken before the cancel could matter. Of a message sent again, one more request
                    // may still land: the entry goes on watching for it, and this is not told again.
                    // A copy kept for an edit of it goes with that: the message went out after all.
                    dropKeptCopiesOf(sessionId, localId)
                    if (entry?.word !== 'taken') say('queuedMessages.cancelTooLate', localId)
                    if (entry?.again) noteAbortedSendWord(sessionId, localId, 'taken')
                    else forgetSendAborted(sessionId, localId)
                    continue
                }
                // The hub remembers a cancel of it — the one made on the wire, or the one that removed
                // its row — so it will not be had, even if a request of it lands later.
                if ((state.cancelledBeforeArrivalLocalIds ?? []).includes(localId)) {
                    // A row of it may still be in the window. A page reloaded within a breath of the
                    // cancel comes back with the window stored just before it; the hub took nothing, so
                    // it has no row whose cancel would carry this one away, and it would wait there for
                    // an agent that is never given it. The hub's word is that the message will not be
                    // had: no row of it is one to keep.
                    removeOptimisticMessage(sessionId, localId)
                    // Unless that was told already, by the row action that had the hub drop a row of it.
                    if (entry?.word !== 'cancelled') say('queuedMessages.cancelled', localId)
                    forgetSendAborted(sessionId, localId)
                    continue
                }
                const waiting = state.queuedLocalIds.includes(localId)
                    || (state.indeterminateLocalIds ?? []).includes(localId)
                if (!waiting) {
                    // The hub has no such message yet. That is its first word, not its last: on a
                    // slow line the request could still be on its way, and the hub may still be
                    // working on it. So it is said as what it is, the entry stays until it expires,
                    // and it is asked again below — unless the hub has said already how a row of it
                    // went, which its having nothing now does not unsay.
                    if (entry?.word === undefined) say('queuedMessages.cancelPending', localId)
                    // Nor, asked, a cancel of it: the page tells the hub of the cancel here, so that the
                    // message is not taken in should its request land before the next question — on a
                    // hub that remembers cancels. The hub's taking it is kept with the entry: it is what
                    // stands when the entry expires. One request at a time for a send; one that fails
                    // is sent again on a later pass.
                    cancelling.add(localId)
                    api.cancelMessage(sessionId, localId, { automatic: true })
                        .then((result) => {
                            if (result.status === 'cancelled') noteAbortedSendWord(sessionId, localId, 'accepted')
                            else if (result.status === 'invoked') {
                                noteAbortedSendWord(sessionId, localId, 'taken')
                                dropKeptCopiesOf(sessionId, localId)
                            }
                        }, () => {
                            // Not answered: told again on a later pass, which the end of this one schedules.
                        })
                        .finally(() => cancelling.delete(localId))
                    continue
                }
                cancelling.add(localId)
                // The hub knows a row by its local id as well as by its own.
                api.cancelMessage(sessionId, localId, { automatic: true })
                    .then((result) => {
                        unreachable.delete(localId)
                        rowAnswered(localId, entry, result)
                    }, () => {
                        // Not answered: asked about again on the next pass, which the end of this one schedules.
                    })
                    .finally(() => cancelling.delete(localId))
            }
            // Something is still unsettled: the hub had nothing of it yet, or its cancel is out or
            // was not answered. Asked about again, later, until it is settled or too old to matter;
            // the hub may be a while: it translates one prompt of a session at a time.
            if (!disposed && toAskOf().length > 0) scheduleAgain()
        }
        const scheduleProbe = (delayMs = probeDelayMs) => {
            // Asked at the usual pace (a send was just cancelled): the slow pace starts over.
            if (delayMs === probeDelayMs) slowProbes = 0
            if (probeTimer !== null) clearTimeout(probeTimer)
            probeTimer = setTimeout(() => { probeTimer = null; void probe() }, delayMs)
        }
        /** Asks again at the slow pace: each wait longer than the one before, down to the last, which repeats. */
        const scheduleAgain = () => {
            const againMs = probeAgainMsRef.current
            scheduleProbe(againMs[Math.min(slowProbes, againMs.length - 1)])
            slowProbes += 1
        }

        reconcile()
        scheduleProbe()
        const unsubscribeWindow = subscribeMessageWindow(sessionId, reconcile)
        const unsubscribeAborted = subscribeAbortedSends(() => { reconcile(); scheduleProbe() })
        return () => {
            disposed = true
            if (probeTimer !== null) clearTimeout(probeTimer)
            unsubscribeWindow()
            unsubscribeAborted()
        }
    }, [sessionId, api, probeDelayMs])
}
