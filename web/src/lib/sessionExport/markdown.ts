import { safeStringify, redactDisplayLinksToolInput, shouldRedactDisplayLinksToolInput } from '@hapi/protocol'
import { normalizeDecryptedMessage } from '@/chat/normalize'
import { renderEventLabel } from '@/chat/presentation'
import type { NormalizedAgentContent, NormalizedMessage } from '@/chat/types'
import type { HapiSessionExport } from '@/types/api'

function getSessionTitle(payload: HapiSessionExport): string {
    const metadata = payload.session.metadata
    if (metadata?.name) return metadata.name
    if (metadata?.summary?.text) return metadata.summary.text
    if (metadata?.path) {
        const parts = metadata.path.split('/').filter(Boolean)
        return parts.at(-1) ?? metadata.path
    }
    return payload.session.id.slice(0, 8)
}

function escapeYamlString(value: string): string {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\r/g, '\\r')
        .replace(/\n/g, '\\n')
}

function formatTimestamp(value: number): string {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

function formatFrontMatter(payload: HapiSessionExport, title: string): string {
    const metadata = payload.session.metadata
    const scratchlist = payload.scratchlist ?? []
    const lines = [
        '---',
        `title: "${escapeYamlString(title)}"`,
        `sessionId: "${escapeYamlString(payload.session.id)}"`,
        `exportedAt: "${formatTimestamp(payload.exportedAt)}"`,
        `messageCount: ${payload.messages.length}`,
        `scratchlistCount: ${scratchlist.length}`
    ]
    if (metadata?.path) {
        lines.push(`path: "${escapeYamlString(metadata.path)}"`)
    }
    if (metadata?.host) {
        lines.push(`host: "${escapeYamlString(metadata.host)}"`)
    }
    if (metadata?.flavor) {
        lines.push(`agent: "${escapeYamlString(metadata.flavor)}"`)
    }
    lines.push('---')
    return lines.join('\n')
}

function formatScratchlistSection(payload: HapiSessionExport): string | null {
    const entries = payload.scratchlist ?? []
    if (entries.length === 0) return null

    const blocks: string[] = ['## Scratchlist']
    for (const entry of entries) {
        const timestamp = formatTimestamp(entry.createdAt)
        const attachments = entry.attachments?.length
            ? `\n\n${entry.attachments.map((attachment) => `- Attachment: ${attachment.filename} (${attachment.mimeType}, ${attachment.size} bytes)`).join('\n')}`
            : ''
        blocks.push(`### Note\n\n_Time: ${timestamp}_\n\n${entry.text}${attachments}`)
    }
    return blocks.join('\n\n')
}

function truncate(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value
    return `${value.slice(0, maxLength - 1)}…`
}

function formatToolInput(name: string, input: unknown): string {
    const safeInput = shouldRedactDisplayLinksToolInput(name) ? redactDisplayLinksToolInput(input) : input
    if (safeInput == null) return ''
    const text = safeStringify(safeInput).trim()
    return text ? ` — ${truncate(text.replace(/\s+/g, ' '), 160)}` : ''
}

/** Explicit Markdown link so spaced hrefs stay one destination (autolink stops at space). */
export function formatDisplayLinkMarkdown(url: { href: string; title?: string }): string {
    // Fold title newlines to spaces so a blank line cannot split the MD link.
    const labelRaw = (url.title?.replace(/\s+/g, ' ').trim() || url.href)
    // Escape Markdown / entity-significant punctuation so the label stays
    // literal text: [] keep one span, <> block nested autolinks, & blocks
    // character references (&copy; → ©), and *_` block emphasis/code.
    const label = labelRaw
        .replace(/\\/g, '\\\\')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .replace(/</g, '\\<')
        .replace(/>/g, '\\>')
        .replace(/&/g, '\\&')
        .replace(/\*/g, '\\*')
        .replace(/_/g, '\\_')
        .replace(/`/g, '\\`')
        .replace(/~/g, '\\~')
    // Angle-bracket destinations keep raw spaces, existing %escapes, and IPv6
    // host brackets intact (encodeURI would turn %20→%2520 and [→%5B). Literal
    // <> are percent-encoded; bare & becomes &amp; so CommonMark entity decode
    // preserves spellings like /a&amp;b instead of collapsing them to /a&b.
    const destination = url.href
        .replace(/&/g, '&amp;')
        .replace(/</g, '%3C')
        .replace(/>/g, '%3E')
    return `[${label}](<${destination}>)`
}

function formatAgentContentBlock(block: NormalizedAgentContent): string | null {
    switch (block.type) {
        case 'text':
            return block.text
        case 'reasoning':
            return `> Reasoning: ${block.text}`
        case 'tool-call':
            return `- Tool: ${block.name}${formatToolInput(block.name, block.input)}`
        case 'tool-result': {
            const label = block.is_error ? 'Tool error' : 'Tool result'
            const content = safeStringify(block.content).trim()
            return content ? `- ${label}: ${truncate(content.replace(/\s+/g, ' '), 240)}` : `- ${label}`
        }
        case 'generated-image':
            return `- Generated image: ${block.fileName}`
        case 'display-links': {
            const links = block.urls.map((url) => `- Link: ${formatDisplayLinkMarkdown(url)}`)
            return links.join('\n') || null
        }
        case 'codex-review':
            return `- Codex review: ${block.review.overallCorrectness ?? 'review'} (${block.review.findings.length} findings)`
        case 'summary':
            return `> Summary: ${block.summary}`
        case 'sidechain':
            return null
        default: {
            const _exhaustive: never = block
            return safeStringify(_exhaustive)
        }
    }
}

function formatNormalizedMessage(message: NormalizedMessage): string | null {
    const timestamp = formatTimestamp(message.createdAt)
    if (message.role === 'user') {
        const attachments = message.content.attachments?.length
            ? `\n\n${message.content.attachments.map((attachment) => `- Attachment: ${attachment.filename} (${attachment.mimeType}, ${attachment.size} bytes)`).join('\n')}`
            : ''
        return `## User\n\n_Time: ${timestamp}_\n\n${message.content.text}${attachments}`
    }

    if (message.role === 'event') {
        return `## Event\n\n_Time: ${timestamp}_\n\n${renderEventLabel(message.content)}`
    }

    const parts = message.content
        .map(formatAgentContentBlock)
        .filter((part): part is string => Boolean(part && part.trim()))

    if (parts.length === 0) {
        return null
    }

    return `## Assistant\n\n_Time: ${timestamp}_\n\n${parts.join('\n\n')}`
}

export function serializeSessionMarkdown(payload: HapiSessionExport): string {
    const title = getSessionTitle(payload)
    const sections: string[] = [
        formatFrontMatter(payload, title),
        `# ${title}`,
        `Session: \`${payload.session.id}\``,
        `Exported: ${formatTimestamp(payload.exportedAt)}`
    ]

    const scratchlistSection = formatScratchlistSection(payload)
    if (scratchlistSection) sections.push(scratchlistSection)

    for (const message of payload.messages) {
        const normalized = normalizeDecryptedMessage(message)
        if (!normalized) continue
        const section = formatNormalizedMessage(normalized)
        if (section) sections.push(section)
    }

    return `${sections.join('\n\n')}\n`
}
