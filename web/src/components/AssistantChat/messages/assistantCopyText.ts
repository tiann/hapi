import type { ThreadAssistantMessagePart } from '@assistant-ui/react'
import { stripNotifySummaryFooter } from '@hapi/protocol/messages'

function formatDisplayLinksCopy(artifact: unknown): string | null {
    if (!artifact || typeof artifact !== 'object') return null
    const record = artifact as { kind?: unknown; urls?: unknown }
    if (record.kind !== 'display-links' || !Array.isArray(record.urls)) return null
    const lines: string[] = []
    for (const item of record.urls) {
        if (!item || typeof item !== 'object') continue
        const href = (item as { href?: unknown }).href
        if (typeof href !== 'string' || href.trim().length === 0) continue
        const title = (item as { title?: unknown }).title
        const trimmedTitle = typeof title === 'string' ? title.trim() : ''
        lines.push(trimmedTitle.length > 0 ? `${trimmedTitle}: ${href}` : href)
    }
    return lines.length > 0 ? lines.join('\n') : null
}

function partCopyText(
    part: ThreadAssistantMessagePart,
    stripNotifySummary: boolean,
): string | null {
    if (part.type === 'text') {
        const trimmed = part.text.trim()
        if (!trimmed) return null
        return stripNotifySummary ? stripNotifySummaryFooter(trimmed) : trimmed
    }
    if (part.type === 'tool-call' && part.toolName === 'DisplayLinks') {
        return formatDisplayLinksCopy(
            'artifact' in part ? (part as { artifact?: unknown }).artifact : undefined,
        )
    }
    return null
}

export function getAssistantCopyText(
    parts: readonly ThreadAssistantMessagePart[],
    options?: { stripNotifySummary?: boolean }
): string {
    const strip = options?.stripNotifySummary === true
    return parts
        .map((part) => partCopyText(part, strip))
        .filter((text): text is string => typeof text === 'string' && text.length > 0)
        .join('\n\n')
}
