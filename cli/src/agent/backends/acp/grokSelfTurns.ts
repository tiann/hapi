import { isObject } from '@hapi/protocol'
import type { AgentMessage } from '@/agent/types'
import type { AcpSdkBackend } from './AcpSdkBackend'

/**
 * Grok Build starts turns by itself: when a background task finishes it
 * wakes up and answers (`features.auto_wake`). Such a turn never goes through
 * `session/prompt` and sends no `state_update`, so without this HAPI shows no
 * work and, worse, never marks the turn's end — a peer waiting on the reply
 * is never told (#2930). Grok announces every turn, these included, only on
 * its own extension channel:
 *
 * - start: `_x.ai/queue/changed` with a `runningPromptId`
 * - end: `_x.ai/session_notification` `turn_completed`, or
 *   `_x.ai/queue/changed` with no `runningPromptId`
 *
 * A HAPI prompt's turn ends before its `session/prompt` call returns, so a
 * turn that ends while no HAPI prompt is in flight is one Grok started. That
 * includes one that started while the previous prompt was still draining
 * output: it is not reported as started then, but `running()` says it is, and
 * its end is reported. Notifications are handled one at a time, in order.
 * Other agents never send these.
 */
export function watchGrokSelfTurns<T = void>(backend: AcpSdkBackend, hooks: {
    promptInFlight: () => boolean
    onStart: () => void
    /** Sink for output of a turn that starts before any HAPI prompt has run. */
    onMessage: (message: AgentMessage) => void
    /** Settles what the launcher tracked per turn, at the end notification's place in the output stream. */
    settle?: () => T
    onEnd: (settled: T) => void | Promise<void>
}): { running: () => boolean } {
    let running: string | null = null
    let chain: Promise<void> = Promise.resolve()
    const serially = (step: () => void | Promise<void>): Promise<null> => {
        chain = chain.then(step).catch(() => {})
        return chain.then(() => null)
    }
    // Taken as the notification arrives, so a later turn's output already queued
    // behind it stays out of this turn's flush (and ready).
    const flushHere = (): Promise<T> | null => hooks.promptInFlight()
        ? null
        : backend.flushPendingMessageBuffersInOrder(hooks.settle)
    const end = async (flushed: Promise<T> | null) => {
        if (running === null) return
        running = null
        if (flushed) await hooks.onEnd(await flushed)
    }
    backend.registerExtensionRequestHandler('_x.ai/queue/changed', (params) => {
        if (!isObject(params)) return serially(async () => {})
        const id = typeof params.runningPromptId === 'string' && params.runningPromptId.length > 0
            ? params.runningPromptId
            : null
        if (id !== null && !hooks.promptInFlight()) backend.openIdleMessageHandler(hooks.onMessage)
        const flushed = id === null ? flushHere() : null
        return serially(async () => {
        if (id === null) return end(flushed)
        const started = running === null
        running = id
        if (started && !hooks.promptInFlight()) hooks.onStart()
        })
    }, true)
    backend.registerExtensionRequestHandler('_x.ai/session_notification', (params) => {
        const completed = isObject(params) && isObject(params.update) && params.update.sessionUpdate === 'turn_completed'
        const flushed = completed ? flushHere() : null
        return serially(async () => {
            if (completed) await end(flushed)
        })
    }, true)
    return { running: () => running !== null }
}
