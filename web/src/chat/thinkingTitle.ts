import type { NormalizedMessage } from '@/chat/types'

/** Codex can send only the titles of a thought; its own terminal shows them as status, not in the chat. */
export function isTitlesOnly(text: string): boolean {
    return /^\s*\*\*[^*\n]+\*\*(?:\s*\n\s*\*\*[^*\n]+\*\*)*\s*$/.test(text)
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
            let title: string | undefined
            for (const match of part.text.matchAll(/^[^\S\n]*\*\*([^*\n]+)\*\*\s*$/gm)) title = match[1]
            if (title) return title
        }
    }
    return null
}
