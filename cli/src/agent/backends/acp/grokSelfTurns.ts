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
 * its end is reported. Start and end are applied in the order of the ACP
 * output stream, so one wakeup's ready never carries the next one's reply.
 * Other agents never send these.
 */
export function watchGrokSelfTurns(backend: AcpSdkBackend, hooks: {
    promptInFlight: () => boolean
    /** Runs at the start notification's place in the output stream. */
    onStart: () => void
    /** Sink for output of a turn that starts before any HAPI prompt has run. */
    onMessage: (message: AgentMessage) => void
    /**
     * Runs at the end notification's place in the output stream, right after the
     * turn's own output was flushed and before any later turn's output is
     * handled. Synchronous, so its ready cannot slip behind the next turn.
     */
    onEnd: () => void
}): { running: () => boolean } {
    let running: string | null = null
    // Ended, but its last output is still being flushed: it still counts as running until then.
    let finishing = 0
    // Output and these notifications share the backend's update queue, so a turn's
    // start, output, end and ready keep the order Grok sent them in.
    const inOrder = (step: () => void): Promise<void> => backend.flushPendingMessageBuffersInOrder(step)
    const end = (): Promise<void> => {
        if (running === null) return Promise.resolve()
        running = null
        // A HAPI prompt in flight owns the turn's end.
        if (hooks.promptInFlight()) return Promise.resolve()
        finishing++
        return inOrder(() => {
            try {
                if (!hooks.promptInFlight()) hooks.onEnd()
            } finally {
                finishing--
            }
        })
    }
    backend.registerExtensionRequestHandler('_x.ai/queue/changed', async (params) => {
        if (!isObject(params)) return null
        const id = typeof params.runningPromptId === 'string' && params.runningPromptId.length > 0
            ? params.runningPromptId
            : null
        if (id === null) {
            await end()
            return null
        }
        const started = running === null
        running = id
        if (started && !hooks.promptInFlight()) {
            backend.openIdleMessageHandler(hooks.onMessage)
            await inOrder(hooks.onStart)
        }
        return null
    }, true)
    backend.registerExtensionRequestHandler('_x.ai/session_notification', async (params) => {
        if (isObject(params) && isObject(params.update) && params.update.sessionUpdate === 'turn_completed') {
            await end()
        }
        return null
    }, true)
    return { running: () => running !== null || finishing > 0 }
}
