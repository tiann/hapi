import { isObject } from '@hapi/protocol'
import type { AcpSdkBackend } from './AcpSdkBackend'

/**
 * Grok Build starts turns by itself: when a background task finishes it
 * wakes up and answers (`features.auto_wake`). Such a turn never goes through
 * `session/prompt` and sends no `state_update`, so without this HAPI shows no
 * work and, worse, never marks the turn's end — a peer waiting on the reply
 * is never told (#2930). Grok announces these turns only on its own
 * extension channel:
 *
 * - start: `_x.ai/queue/changed` with a `runningPromptId`
 * - end: `_x.ai/session_notification` `turn_completed`, or
 *   `_x.ai/queue/changed` with no `runningPromptId`
 *
 * Only turns that start while no HAPI prompt is in flight are reported; a
 * HAPI prompt owns its own start and end. Other agents never send these.
 */
export function watchGrokSelfTurns(backend: AcpSdkBackend, hooks: {
    promptInFlight: () => boolean
    onStart: () => void
    onEnd: () => void | Promise<void>
}): void {
    let selfTurn = false
    const end = async () => {
        if (!selfTurn) return
        selfTurn = false
        // A HAPI prompt that arrived meanwhile reports its own end.
        if (!hooks.promptInFlight()) await hooks.onEnd()
    }
    backend.registerExtensionRequestHandler('_x.ai/queue/changed', async (params) => {
        if (!isObject(params)) return null
        if (typeof params.runningPromptId === 'string' && params.runningPromptId.length > 0) {
            if (!selfTurn && !hooks.promptInFlight()) {
                selfTurn = true
                hooks.onStart()
            }
        } else {
            await end()
        }
        return null
    }, true)
    backend.registerExtensionRequestHandler('_x.ai/session_notification', async (params) => {
        if (isObject(params) && isObject(params.update) && params.update.sessionUpdate === 'turn_completed') {
            await end()
        }
        return null
    }, true)
}
