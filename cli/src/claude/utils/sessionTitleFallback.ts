import { open, readFile } from 'node:fs/promises'
import { sep } from 'node:path'
import type { ApiSessionClient } from '@/api/apiSession'
import { getHapiBlobsDir } from '@/constants/uploadPaths'
import { customTitleOf } from './customTitle'
import { getProjectPath } from './path'
import { findClaudeSessionFileSync } from './transcriptEntry'

const MAX_FALLBACK_TITLE_LENGTH = 80

export function createSessionTitleFallback(message: string): string | null {
    const normalized = message.replace(/\s+/g, ' ').trim()
    if (!normalized) return null
    if (normalized.length <= MAX_FALLBACK_TITLE_LENGTH) return normalized

    return normalized.slice(0, MAX_FALLBACK_TITLE_LENGTH - 1).trimEnd() + '…'
}

/** Drop the @path references prepended for uploads; upload filenames contain no whitespace. */
export function stripAttachmentReferences(message: string): string {
    const prefix = `@${getHapiBlobsDir()}${sep}`
    return message.split(/(\s+)/).filter((part) => !part.startsWith(prefix)).join('')
}

export function applySessionTitleFallback(
    client: Pick<ApiSessionClient, 'updateMetadata'>,
    message: string
): boolean {
    const title = createSessionTitleFallback(message)
    if (!title) return false

    client.updateMetadata((metadata) => {
        if (metadata.name?.trim() || metadata.summary?.text.trim()) return metadata

        return {
            ...metadata,
            summary: {
                text: title,
                updatedAt: Date.now()
            }
        }
    })
    return true
}

export type TranscriptTitles = {
    /** Claude Code's generated title. */
    aiTitle: string | null
    /** Latest `/rename` title. */
    customTitle: string | null
}

async function readTranscriptText(path: string, tailBytes?: number): Promise<string> {
    if (tailBytes === undefined) return readFile(path, 'utf8')
    const file = await open(path, 'r')
    try {
        const { size } = await file.stat()
        const start = Math.max(0, size - tailBytes)
        const buffer = Buffer.alloc(size - start)
        const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
        return buffer.subarray(0, bytesRead).toString('utf8')
    } finally {
        await file.close()
    }
}

/**
 * Latest native titles in the session transcript. `tailBytes` reads only the end
 * of the file; a line cut by the tail boundary fails to parse and is skipped.
 */
export async function readTranscriptTitles(
    workingDirectory: string,
    sessionId: string,
    tailBytes?: number
): Promise<TranscriptTitles> {
    const titles: TranscriptTitles = { aiTitle: null, customTitle: null }
    let content: string
    try {
        const path = findClaudeSessionFileSync(sessionId, { projectDir: getProjectPath(workingDirectory) })
        content = await readTranscriptText(path, tailBytes)
    } catch {
        return titles
    }

    for (const line of content.split('\n')) {
        if (!line.includes('"ai-title"') && !line.includes('"custom-title"')) continue
        try {
            const entry = JSON.parse(line)
            if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') titles.aiTitle = entry.aiTitle
            titles.customTitle = customTitleOf(entry) ?? titles.customTitle
        } catch {
            // Partial line: still being written, or cut by the tail boundary.
        }
    }
    return titles
}
