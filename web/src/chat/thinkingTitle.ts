import type { NormalizedMessage } from '@/chat/types'

/** Codex can send only the titles of a thought; its own terminal shows them as status, not in the chat. */
export function isTitlesOnly(text: string): boolean {
    return /^\s*(?:\*\*[^*\n]+\*\*\s*)+$/.test(text)
}

/** The newest title of a thought in the hub's current turn. It stays through the tools that follow. */
export function getThinkingTitle(messages: readonly NormalizedMessage[], hubStartedAt: number | null): string | null {
    if (hubStartedAt === null) return null
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (message.createdAt < hubStartedAt) return null
        if (message.role !== 'agent' || message.isSidechain) continue
        for (const part of [...message.content].reverse()) {
            if (part.type !== 'reasoning') continue
            const title = [...part.text.matchAll(/^\*\*([^*\n]+)\*\*\s*$/gm)].at(-1)
            if (title) return title[1]
        }
    }
    return null
}
