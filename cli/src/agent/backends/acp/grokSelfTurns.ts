import { isObject } from '@hapi/protocol'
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
export function watchGrokSelfTurns(backend: AcpSdkBackend, hooks: {
    promptInFlight: () => boolean
    onStart: () => void
    onEnd: () => void | Promise<void>
}): { running: () => boolean } {
    let running: string | null = null
    let chain: Promise<void> = Promise.resolve()
    const serially = (step: () => void | Promise<void>): Promise<null> => {
        chain = chain.then(step).catch(() => {})
        return chain.then(() => null)
    }
    const end = async () => {
        if (running === null) return
        running = null
        if (!hooks.promptInFlight()) await hooks.onEnd()
    }
    backend.registerExtensionRequestHandler('_x.ai/queue/changed', (params) => serially(async () => {
        if (!isObject(params)) return
        const id = typeof params.runningPromptId === 'string' && params.runningPromptId.length > 0
            ? params.runningPromptId
            : null
        if (id === null) return end()
        const started = running === null
        running = id
        if (started && !hooks.promptInFlight()) hooks.onStart()
    }), true)
    backend.registerExtensionRequestHandler('_x.ai/session_notification', (params) => serially(async () => {
        if (isObject(params) && isObject(params.update) && params.update.sessionUpdate === 'turn_completed') {
            await end()
        }
    }), true)
    return { running: () => running !== null }
}
