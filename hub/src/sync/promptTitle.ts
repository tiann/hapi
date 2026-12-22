import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import { extractUserText, TITLE_SUGGESTION_MAX_TITLE_CHARS } from './titleSuggestion'

/** An inline `@path` reference to an upload; upload filenames contain no whitespace. */
const ATTACHMENT_REFERENCE = /^@\S*[\\/]hapi-blobs[\\/]/

/**
 * Provisional session title from a user prompt, like a chat app's untitled
 * conversation. Slash commands are skipped because they name an action, not
 * the conversation, and attachment references because they are only a path.
 */
export function createPromptTitle(content: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (record?.role !== 'user') return null
    const text = extractUserText(record.content)
        ?.split(/\s+/)
        .filter((part) => !ATTACHMENT_REFERENCE.test(part))
        .join(' ')
        .trim()
    if (!text || text.startsWith('/')) return null
    if (text.length <= TITLE_SUGGESTION_MAX_TITLE_CHARS) return text
    return text.slice(0, TITLE_SUGGESTION_MAX_TITLE_CHARS - 1).trimEnd() + '…'
}
