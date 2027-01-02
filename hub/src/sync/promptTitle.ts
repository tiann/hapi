import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import { cutTitle, extractUserText, TITLE_SUGGESTION_MAX_TITLE_CHARS } from './titleSuggestion'

/**
 * An inline `@path` reference to an upload: an absolute path ending in
 * `hapi-blobs/<directory>/<file>`. The temp directory before it may contain
 * spaces; the generated directory and file names never do.
 */
const ATTACHMENT_REFERENCE = /(?<!\S)@(?:[A-Za-z]:)?[\\/][^@\r\n]*?[\\/]hapi-blobs[\\/][^\s\\/]+[\\/][^\s\\/]+(?!\S)/g

/**
 * Provisional session title from a user prompt, like a chat app's untitled
 * conversation. Slash commands are skipped because they name an action, not
 * the conversation, and attachment references because they are only a path.
 */
export function createPromptTitle(content: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(content)
    if (record?.role !== 'user') return null
    const text = extractUserText(record.content)
        ?.replace(ATTACHMENT_REFERENCE, '')
        .replace(/\s+/g, ' ')
        .trim()
    if (!text || text.startsWith('/')) return null
    if (text.length <= TITLE_SUGGESTION_MAX_TITLE_CHARS) return text
    return cutTitle(text, TITLE_SUGGESTION_MAX_TITLE_CHARS - 1).trimEnd() + '…'
}
