import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { useWaitingPlacement } from '@/hooks/useQueuedMessages'
import { waitingRowKey } from '@/lib/pending-messages'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { useOptionalQueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'
import { getUserBubbleClassName, UserBubbleContent } from '@/components/AssistantChat/messages/user-bubble'
import { MessageAttachments } from '@/components/AssistantChat/messages/MessageAttachments'
import { getUserSendPhase, UserSendLine } from '@/components/AssistantChat/messages/UserSendState'
import { UserTranslationNote } from '@/components/AssistantChat/messages/UserTranslationNote'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'

/** What a row offers outside a session (a test that renders it on its own): its state, and nothing to click. */
const NO_ACTIONS: QueuedRowActions = {
    sending: true,
    failed: false,
    awaitingCancel: false,
    canCancel: false,
    cancel: () => {},
    canDismiss: false,
    dismiss: () => {},
    canEdit: false,
    edit: () => {},
    canSteer: false,
    steer: () => {},
    steerPending: false,
    needsResolution: false,
    waitingForCompaction: false,
    deliveryPending: false,
    retryOutcome: () => {},
    retryPending: false,
}

function PendingUserMessage(props: {
    row: DecryptedMessage
    sessionId: string
    agentBusy: boolean
    arrived: boolean
    actions: QueuedRowActions
    /** Set once the row is in the list: the thread follows its tail and plays the row's arrival. */
    onShown: (row: HTMLDivElement) => void
}) {
    const rowRef = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        if (rowRef.current) props.onShown(rowRef.current)
    }, [props.onShown])
    const { row, actions } = props
    const chat = useOptionalHappyChatContext()
    const { text, attachments, translatedFrom, translationFailed } = readUserContent(row)
    const [showSentText, setShowSentText] = useState(false)
    // A translated prompt shows what the user typed, as it does once the agent has taken it.
    const shownText = typeof translatedFrom === 'string' && !showSentText ? translatedFrom : text
    const sendState = { sessionId: props.sessionId, row, actions, agentBusy: props.agentBusy }
    // Whether the message arrived, decided once, as this row was first drawn: the thread animates it
    // through this attribute (see HappyThread), which stays for as long as the row does.
    const [arrived] = useState(() => props.arrived)
    return (
        <div
            ref={rowRef}
            className="happy-message flex flex-col items-end scroll-mt-4"
            data-hapi-message-role="user"
            data-hapi-pending-row="true"
            data-hapi-local-send={arrived ? 'true' : undefined}
            data-hapi-send-phase={getUserSendPhase(row, props.agentBusy)}
        >
            <div className={getUserBubbleClassName(row.status)}>
                <div className="min-w-0">
                    {shownText.length > 0 ? <UserBubbleContent text={shownText} /> : null}
                    {attachments.length > 0 ? <MessageAttachments attachments={attachments} /> : null}
                </div>
                <UserTranslationNote
                    text={text}
                    translatedFrom={translatedFrom}
                    translationFailed={translationFailed}
                    sending={row.status === 'sending'}
                    inputTranslationEnabled={chat?.inputTranslationEnabled}
                    showSentText={showSentText}
                    onToggleSentText={() => setShowSentText((value) => !value)}
                />
                {/* Under the text, inside the bubble: the line with the state on the left and the buttons at its end. */}
                <UserSendLine {...sendState} />
            </div>
        </div>
    )
}

/** The words and files of a user row, whatever shape the hub stores them in, and what input translation did to them. */
function readUserContent(row: DecryptedMessage): {
    text: string
    attachments: AttachmentMetadata[]
    translatedFrom: string | undefined
    translationFailed: boolean
} {
    const normalized = normalizeDecryptedMessage(row)
    const empty = { text: '', attachments: [] as AttachmentMetadata[], translatedFrom: undefined, translationFailed: false }
    if (normalized?.role !== 'user') return empty
    const meta = normalized.meta
    const record = typeof meta === 'object' && meta !== null ? meta as Record<string, unknown> : {}
    return {
        text: normalized.content.text ?? '',
        attachments: normalized.content.attachments ?? [],
        translatedFrom: typeof record.translatedFrom === 'string' ? record.translatedFrom : undefined,
        translationFailed: record.translationFailed === true,
    }
}

/**
 * The message on its way to the agent, drawn after the thread's own messages in the same list.
 *
 * It is there only while the agent is free to take it: from the moment it leaves the composer it is
 * part of the conversation, the last thing said, until the agent takes it. While the agent is
 * working, a message sent now cannot go anywhere until the turn ends, so it is not drawn here: it
 * waits in the queue panel above the composer (QueuedMessagesBar), with the ones typed behind
 * another message and the ones scheduled for later, and rises into the thread if the agent turns
 * free before taking it (the rule is `placeWaitingMessages`). A message that is already here stays
 * until the agent takes it, whatever the agent does in the meantime.
 *
 * There is never more than one. A message typed while another is on its way takes this place when
 * the one before it is taken; only then does it leave for the agent (useSendMessage keeps them in
 * that order).
 *
 * It is not a thread message. The thread holds what the agent already has; a message still on its
 * way would otherwise be taken for the last thing said while the agent works, and read as the
 * start of the next answer.
 */
export function PendingUserMessages(props: {
    sessionId: string
    agentBusy: boolean
    /** The thread is at the end of the conversation; false while it shows an older part of it, when nothing waits here. */
    threadAtTail?: boolean
    /** A waiting row was just drawn in the thread. */
    onRowShown?: (row: HTMLDivElement) => void
}) {
    const { inThread: head } = useWaitingPlacement(props.sessionId, props.agentBusy, props.threadAtTail !== false)
    // Read here, in the component that also reads the rows, so a change to either re-reads both:
    // a row acted on and its actions must never be a render apart.
    const queuedActions = useOptionalQueuedMessageActions()

    // Which messages have been drawn here, and whether any commit has happened yet. One that is new
    // here has just arrived: typed while nothing else was on its way, or it has just left the queue
    // panel, be it that the one before it was taken or that the agent turned free. Either way it
    // rises into the thread. What was already waiting when the conversation opened, or was drawn
    // here before, does not: a row the window drops for a tick and puts back must not arrive twice.
    // Kept through an effect, not written while rendering, so a render that is run again gives the
    // same answer.
    const drawnRef = useRef<{ committed: boolean; heads: ReadonlySet<string> }>({ committed: false, heads: new Set() })
    const drawn = drawnRef.current
    const headKey = head ? waitingRowKey(head) : null
    const arrived = headKey !== null && drawn.committed && !drawn.heads.has(headKey)
    useEffect(() => {
        drawnRef.current = {
            committed: true,
            heads: headKey === null ? drawn.heads : new Set([...drawn.heads, headKey]),
        }
    }, [headKey])

    if (!head) return null
    return (
        <PendingUserMessage
            key={waitingRowKey(head)}
            row={head}
            sessionId={props.sessionId}
            agentBusy={props.agentBusy}
            arrived={arrived}
            actions={queuedActions?.row(head) ?? NO_ACTIONS}
            onShown={props.onRowShown ?? noop}
        />
    )
}

function noop() {}
