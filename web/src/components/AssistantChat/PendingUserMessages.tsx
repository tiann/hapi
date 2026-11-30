import { useEffect, useRef, useState } from 'react'
import type { AttachmentMetadata, DecryptedMessage } from '@/types/api'
import type { QueuedRowActions } from '@/components/AssistantChat/queuedMessageActions'
import { useWaitingMessages } from '@/hooks/useQueuedMessages'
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

function rowKey(row: DecryptedMessage): string {
    return row.localId ?? row.id
}

/** Every message the user sends passes through this list; this only keeps the remembered ones from growing for ever. */
const DRAWN_KEEP = 32

/** The last `keep` of them, in the order they came. */
function keepLast(keys: Set<string>, keep: number): Set<string> {
    for (const key of keys) {
        if (keys.size <= keep) break
        keys.delete(key)
    }
    return keys
}

function PendingUserMessage(props: {
    row: DecryptedMessage
    /** Where the message stands in the line of those waiting for the agent: the first is on its way into the agent now. */
    position: number
    sessionId: string
    agentBusy: boolean
    arrived: boolean
    actions: QueuedRowActions
}) {
    const { row, actions } = props
    const chat = useOptionalHappyChatContext()
    const { text, attachments, translatedFrom, translationFailed } = readUserContent(row)
    const [showSentText, setShowSentText] = useState(false)
    // A translated prompt shows what the user typed, as it does once the agent has taken it.
    const shownText = typeof translatedFrom === 'string' && !showSentText ? translatedFrom : text
    const sendState = { sessionId: props.sessionId, row, actions, agentBusy: props.agentBusy, position: props.position }
    // Whether the message arrived, decided once, as this row was first drawn: the thread animates it
    // through this attribute (see HappyThread), which stays for as long as the row does.
    const [arrived] = useState(() => props.arrived)
    return (
        <div
            className="happy-message flex flex-col items-end scroll-mt-4"
            data-hapi-message-role="user"
            data-hapi-pending-row="true"
            data-hapi-local-send={arrived ? 'true' : undefined}
            data-hapi-send-phase={getUserSendPhase(row, props.agentBusy, props.position)}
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
 * The messages the agent does not have yet, drawn after the thread's own messages in the same list:
 * every one of them, in the order the agent takes them.
 *
 * From the moment a message leaves the composer it is part of the conversation, under whatever the
 * agent is producing, until the agent takes it. The first in line is on its way into the agent now;
 * while the agent is working on a turn that was already under way, it waits for that turn to end,
 * and says so. The others wait their turn behind it, and say where they stand ("Queued · 2 in line
 * to send").
 *
 * They are not thread messages. The thread holds what the agent already has; a message still on its
 * way would otherwise be taken for the last thing said while the agent works, and read as the start
 * of the next answer.
 *
 * A message that was not waiting when the conversation opened, and has not been drawn here before,
 * has just arrived: it rises out of the composer (see HappyThread). What was already waiting, or was
 * drawn here before (a row the window drops for a tick and puts back), does not.
 *
 * A message scheduled for later is not here either: it has not been sent, and waits in the pending
 * panel until its time comes.
 */
export function PendingUserMessages(props: { sessionId: string; agentBusy: boolean }) {
    const waiting = useWaitingMessages(props.sessionId)
    // Read here, in the component that also reads the rows, so a change to either re-reads both:
    // a row acted on and its actions must never be a render apart.
    const queuedActions = useOptionalQueuedMessageActions()

    // Which messages have been drawn here, and whether any commit has happened yet. Kept through
    // an effect, not written while rendering, so a render that is run again gives the same answer.
    const drawnRef = useRef<{ committed: boolean; keys: ReadonlySet<string> }>({ committed: false, keys: new Set() })
    const drawn = drawnRef.current
    const keys = waiting.map(rowKey)
    const drawnSoFar = keys.join('\u0000')
    useEffect(() => {
        drawnRef.current = { committed: true, keys: keepLast(new Set([...drawn.keys, ...keys]), DRAWN_KEEP) }
    }, [drawnSoFar])

    return (
        <>
            {waiting.map((row, index) => {
                const key = keys[index]
                return (
                    <PendingUserMessage
                        key={key}
                        row={row}
                        position={index + 1}
                        sessionId={props.sessionId}
                        agentBusy={props.agentBusy}
                        arrived={drawn.committed && !drawn.keys.has(key)}
                        actions={queuedActions?.row(row) ?? NO_ACTIONS}
                    />
                )
            })}
        </>
    )
}
