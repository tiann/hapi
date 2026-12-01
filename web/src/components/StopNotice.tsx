import type { I18nContextValue } from '@/lib/i18n-context'
import type { StopPhase } from '@/hooks/useStopSession'

/** What a notice of a stop is said about. */
export type StopNoticeFacts = {
    phase: StopPhase
    /** Messages parked in the queue: sent, and the agent has not taken them. */
    parkedCount: number
}

/** What the user can do from the notice. */
export type StopNoticeActions = {
    /** Ends the session's process now, without waiting. */
    force: () => void
    /** Asks for the stop again. */
    retry: () => void
    /** Sends what is parked. */
    send: () => void
}

export type StopNoticeView = {
    title: string
    body: string
    action?: { label: string; onClick: () => void }
    /** How long it stays up; null until the user closes it or it is done for. */
    durationMs: number | null
}

/** How long a notice that asks nothing of the user stays up. */
const LINGER_MS = {
    stopped: 2_000,
    forced: 8_000,
    detached: 8_000
} as const

type Translate = I18nContextValue['t']

/**
 * The floating notice of a stop, at each stage of it.
 *
 * While the stop is under way it says so and stays: the user asked for
 * something and is to see it being seen to, with the way to make it final at
 * hand. Once the session has stopped it says that, and if messages are parked
 in the queue it says how many and offers to send them, and stays until they
 are sent or it is closed: that is the one thing left to decide.
 */
export function stopNoticeFor(facts: StopNoticeFacts, actions: StopNoticeActions, t: Translate): StopNoticeView {
    const { phase, parkedCount } = facts
    const withParked = (view: StopNoticeView): StopNoticeView => (parkedCount > 0
        ? {
            ...view,
            body: [view.body, t('stopNotice.stoppedParked', { count: parkedCount })].filter(Boolean).join(' '),
            action: { label: t('stopNotice.send'), onClick: actions.send },
            durationMs: null,
        }
        : view)

    switch (phase) {
        case 'stopping':
            return {
                title: t('stopNotice.stopping'),
                body: t('stopNotice.stoppingBody'),
                action: { label: t('stopNotice.force'), onClick: actions.force },
                durationMs: null,
            }
        case 'forcing':
            return { title: t('stopNotice.forcing'), body: '', durationMs: null }
        case 'stopped':
            return withParked({ title: t('stopNotice.stopped'), body: '', durationMs: LINGER_MS.stopped })
        case 'forced':
            return withParked({ title: t('stopNotice.forced'), body: t('stopNotice.forcedBody'), durationMs: LINGER_MS.forced })
        case 'detached':
            return withParked({
                title: t('stopNotice.detached'),
                body: t('stopNotice.detachedBody'),
                durationMs: LINGER_MS.detached,
            })
        case 'failed':
            return {
                title: t('stopNotice.failed'),
                body: '',
                action: { label: t('stopNotice.retry'), onClick: actions.retry },
                durationMs: null,
            }
    }
}
