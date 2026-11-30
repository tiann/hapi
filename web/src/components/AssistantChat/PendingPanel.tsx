import { useCallback, useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { useParkedScheduled, useWaitingPlacement } from '@/hooks/useQueuedMessages'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { formatPendingTabTime } from '@/lib/pendingTabTime'
import { formatFutureRelativeTime, formatScheduledFireLabel } from '@/lib/scheduledTime'
import { useTranslation } from '@/lib/use-translation'
import { useOptionalQueuedMessageActions } from '@/components/AssistantChat/queuedMessageActions'
import { ClockIcon } from '@/components/AssistantChat/queuedRowParts'
import { ScheduledSendRow } from '@/components/AssistantChat/ScheduledSendRow'
import { WaitingRow } from '@/components/AssistantChat/WaitingRow'
import {
    THREAD_SIDE_PANEL_HEADER_CLASS,
    THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS,
    ThreadSidePanelCloseButton,
    ThreadSidePanelEdge,
    ThreadSidePanelScrim,
    isThreadSidePanelScrim,
} from '@/components/AssistantChat/ThreadSidePanel'

/**
 * On the thread's right edge, halfway down, over whatever is drawn there: as small as it can be read,
 * since it covers that much of the conversation for as long as there is something to show.
 */
const TAB_CLASS = 'absolute right-0 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-0.5 rounded-l-xl border border-r-0 border-[var(--app-border)] bg-[var(--app-bg)]/90 px-1 py-1.5 text-[var(--app-fg)] shadow-sm backdrop-blur hover:bg-[var(--app-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--app-link)]'

/**
 * What is still ahead of the conversation, in one place behind a tab on the thread's right edge:
 * the messages sent while the agent was working, which wait for their turn, and the messages
 * scheduled for a time still ahead. None of them takes room from the conversation, which was the
 * point: the list that sat above the composer took most of the thread on a phone.
 *
 * A message sent while the agent is free is in the thread at once, and stays there until the agent
 * takes it (PendingUserMessages). Sent while the agent is working, it cannot go anywhere until the
 * turn ends, and a long one standing in the conversation would cover the answer being written: it
 * waits here, and is in the thread once the agent is free to take it. A scheduled one has not been
 * sent at all, and waits here until its time comes.
 *
 * The tab says how many messages wait there and when the next one goes out. It is not drawn while
 * there is nothing to show. A press opens the panel over the thread (see ThreadSidePanel), with the
 * same ✎ and ✕ on a message as the list had. On a phone the panel stops short of the left edge, so
 * that there is a strip of scrim to press to close it.
 *
 * The panel closes on its scrim, its ✕, Escape, when the last row is gone, and when the focus
 * leaves it (the user went back to the composer). It starts closed every time a session is opened.
 *
 * Inside a session the actions come from the QueuedMessageActionsProvider the chat shares with the
 * thread, so a row is never acted on twice from two places. Outside one there are none, and a row
 * only shows the message.
 */
export function PendingPanelHost(props: {
    sessionId: string
    /** The agent is working: a message sent now waits here, not in the thread. */
    agentBusy: boolean
    /** The thread is at the end of the conversation. While it shows an older part of it, a message waiting for the agent waits here too. */
    threadAtTail?: boolean
    /** The panel is open. The session keeps this: opening it closes the conversation outline, and the other way round. */
    open: boolean
    onOpenChange: (open: boolean) => void
}) {
    const { t, locale } = useTranslation()
    // The waiting message in the thread is not this panel's; the others are.
    const { inPanel: waiting } = useWaitingPlacement(props.sessionId, props.agentBusy, props.threadAtTail ?? true)
    const scheduled = useParkedScheduled(props.sessionId)
    const queuedActions = useOptionalQueuedMessageActions()
    // The tab says when the next one goes out. That is read against the clock, so it is read again every minute.
    useMinuteTick(scheduled.length > 0)
    const now = Date.now()
    // The list is in fire order, so the first of it is the next to go out.
    const nextAt = scheduled[0]?.scheduledAt ?? null

    const baseId = useId()
    const waitingHeadingId = `${baseId}-waiting`
    const scheduledHeadingId = `${baseId}-scheduled`
    const panelRef = useRef<HTMLElement>(null)
    const tabRef = useRef<HTMLButtonElement>(null)
    // Set when the panel is closed from inside it or from its scrim, so that the focus goes back to the tab.
    const returnFocus = useRef(false)

    const close = useCallback(() => {
        returnFocus.current = true
        props.onOpenChange(false)
    }, [props.onOpenChange])

    // Nothing left to show: the panel goes with it.
    useEffect(() => {
        if (props.open && waiting.length === 0 && scheduled.length === 0) props.onOpenChange(false)
    }, [props.open, waiting.length, scheduled.length, props.onOpenChange])

    // Open, the panel takes the focus itself. That does two things: the composer lets go of it (on a
    // phone the keyboard goes with it), and Escape reaches the panel after a click, which does not
    // always land the focus on what was clicked. Only as it opens: from then on the focus is the
    // user's to move, inside the panel.
    useEffect(() => {
        if (!props.open) return
        panelRef.current?.focus({ preventScroll: true })
    }, [props.open])

    // The focus leaving the panel closes it: the user went back to the composer. The scrim is not
    // a leaving: a press on it lands the focus there first, and the press itself closes the panel —
    // with the focus going back to the tab, which this way would not.
    useEffect(() => {
        if (!props.open) return
        const panel = panelRef.current
        const onFocusIn = (event: FocusEvent) => {
            if (isThreadSidePanelScrim(event.target)) return
            if (event.target instanceof Node && panel && !panel.contains(event.target)) props.onOpenChange(false)
        }
        document.addEventListener('focusin', onFocusIn)
        return () => document.removeEventListener('focusin', onFocusIn)
    }, [props.open, props.onOpenChange])

    // Closed from within, the focus goes back to where it came from: the tab, if there is still one.
    useEffect(() => {
        if (props.open || !returnFocus.current) return
        returnFocus.current = false
        tabRef.current?.focus({ preventScroll: true })
    }, [props.open])

    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        // Not the Escape that dismisses an IME's candidate list: typing a prompt in Chinese or Japanese needs it.
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        close()
    }

    if (props.open) {
        if (waiting.length === 0 && scheduled.length === 0) return null
        const next = nextAt === null ? null : formatScheduledFireLabel(nextAt, t)
        return (
            <>
                <ThreadSidePanelScrim closeLabel={t('pendingPanel.close')} onClose={close} />
                <aside
                    ref={panelRef}
                    id={baseId}
                    role="dialog"
                    aria-label={t('pendingPanel.title')}
                    tabIndex={-1}
                    onKeyDown={onKeyDown}
                    data-testid="pending-panel"
                    className={`${THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS} outline-none`}
                >
                    <ThreadSidePanelEdge />
                    <div className={THREAD_SIDE_PANEL_HEADER_CLASS}>
                        <div className="flex items-center gap-2">
                            <ClockIcon className="h-4 w-4 shrink-0 text-[var(--app-hint)]" />
                            <div className="min-w-0 flex-1">
                                <div className="text-sm font-medium text-[var(--app-fg)]">{t('pendingPanel.title')}</div>
                                {next ? (
                                    <div className="truncate text-xs text-[var(--app-hint)]">{t('pendingPanel.next', { when: next })}</div>
                                ) : null}
                            </div>
                            <ThreadSidePanelCloseButton closeLabel={t('pendingPanel.close')} onClose={close} />
                        </div>
                    </div>
                    <div className="app-scroll-y min-h-0 flex-1 p-3">
                        {waiting.length > 0 ? (
                            <section aria-labelledby={waitingHeadingId} className={scheduled.length > 0 ? 'mb-4' : undefined}>
                                <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--app-hint)]">
                                    <ClockIcon />
                                    <h3 id={waitingHeadingId}>{t('pendingPanel.waiting')}</h3>
                                    <span className="tabular-nums opacity-70">· {waiting.length}</span>
                                </div>
                                <ul className="flex flex-col gap-1.5" aria-labelledby={waitingHeadingId}>
                                    {waiting.map((msg, index) => (
                                        <WaitingRow key={msg.localId ?? msg.id} msg={msg} position={index + 1} actions={queuedActions?.row(msg)} />
                                    ))}
                                </ul>
                            </section>
                        ) : null}
                        <section aria-labelledby={scheduledHeadingId}>
                            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-[var(--app-hint)]">
                                <ClockIcon />
                                <h3 id={scheduledHeadingId}>{t('pendingPanel.scheduled')}</h3>
                                <span className="tabular-nums opacity-70">· {scheduled.length}</span>
                            </div>
                            <ul className="flex flex-col gap-1.5" aria-labelledby={scheduledHeadingId}>
                                {scheduled.map((msg) => (
                                    <ScheduledSendRow key={msg.localId ?? msg.id} msg={msg} actions={queuedActions?.row(msg)} />
                                ))}
                            </ul>
                        </section>
                    </div>
                </aside>
            </>
        )
    }

    const count = waiting.length + scheduled.length
    if (count === 0) return null
    const tabTime = nextAt === null ? null : formatPendingTabTime(nextAt, now, locale)
    const when = nextAt === null ? '' : formatFutureRelativeTime(nextAt, t) ?? ''
    const label = when
        ? t('pendingPanel.tabLabelNext', { count, when })
        : t('pendingPanel.tabLabel', { count })
    return (
        <button
            ref={tabRef}
            type="button"
            data-testid="pending-panel-tab"
            className={TAB_CLASS}
            aria-label={label}
            title={label}
            aria-haspopup="dialog"
            onClick={() => props.onOpenChange(true)}
        >
            <ClockIcon className="h-4 w-4" />
            <span className="text-xs font-semibold leading-none tabular-nums">{count}</span>
            {tabTime ? <span className="text-[10px] leading-none text-[var(--app-hint)] tabular-nums">{tabTime}</span> : null}
        </button>
    )
}
