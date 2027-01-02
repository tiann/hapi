import type { NormalizedMessage } from '@/chat/types'

function titleLine(line: string): string | undefined {
    return /^\*\*([^*]+)\*\*$/.exec(line.trim())?.[1].trim() || undefined
}

/** Check one line at a time: blank lines between titles are common. */
export function isTitlesOnly(text: string): boolean {
    return text.trim().split('\n').every(line => !line.trim() || titleLine(line) !== undefined)
}

/** The newest title of a thought in the hub's current turn. It stays through the tools that follow. */
export function getThinkingTitle(messages: readonly NormalizedMessage[], hubStartedAt: number | null): string | null {
    if (hubStartedAt === null) return null
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if ((message.invokedAt ?? message.createdAt) < hubStartedAt) return null
        if (message.role !== 'agent' || message.isSidechain) continue
        for (let i = message.content.length - 1; i >= 0; i--) {
            const part = message.content[i]
            if (part.type !== 'reasoning' || !part.streamId?.startsWith('codex:')) continue
            const lines = part.text.split('\n')
            for (let j = lines.length - 1; j >= 0; j--) {
                const title = titleLine(lines[j])
                if (title) return title
            }
        }
    }
    return null
}
