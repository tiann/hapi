import type { MessageQueue2 } from '@/utils/MessageQueue2'
import type { MuseaiMode } from './types'

/**
 * museai-acp's only in-session slash command (docs/guide/agents.md): the
 * adapter itself parses a prompt starting with `/mode` and switches between
 * `cloud_muse`/`local_coding`. HAPI never intercepts it — it just must never
 * reach the adapter newline-batched behind or ahead of an unrelated prompt,
 * which would hide it inside a larger message the adapter does not parse as
 * a command.
 */
export function isMuseaiModeCommand(text: string): boolean {
    return /^\/mode\s+(local_coding|cloud_muse)$/i.test(text.trim())
}

/** Mirrors `enqueueCursorUserMessage`: isolate the one real command so it is
 * never newline-batched with an adjacent same-mode prompt. */
export function enqueueMuseaiUserMessage(
    queue: MessageQueue2<MuseaiMode>,
    message: string,
    mode: MuseaiMode,
    localId?: string
): void {
    if (isMuseaiModeCommand(message)) {
        queue.pushIsolated(message.trim(), mode, localId)
        return
    }
    queue.push(message, mode, localId)
}
