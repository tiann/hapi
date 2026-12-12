import { open } from 'node:fs/promises'
import type { AcpSdkBackend } from '@/agent/backends/acp'
import type { PromptContent } from '@/agent/types'
import { MAX_UPLOAD_BYTES } from '@/modules/common/attachmentLimits'
import { readBoundedAttachmentFile } from '@/modules/common/attachmentFile'
import {
    isAuthorizedUploadFile,
    isPathWithinUploadDir,
    type UploadFileIdentity
} from '@/modules/common/handlers/uploads'
import type { HermesAttachment } from '../types'

const INLINE_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

function isInlineImageAttachment(attachment: HermesAttachment): boolean {
    const mimeType = attachment.mimeType?.toLowerCase().trim()
    if (!mimeType) return false
    return INLINE_IMAGE_MIME_TYPES.has(mimeType) || mimeType === 'image/jpg'
}

function normalizeImageMimeType(mimeType: string): string {
    const normalized = mimeType.toLowerCase().trim()
    return normalized === 'image/jpg' ? 'image/jpeg' : normalized
}

export async function buildHermesPromptContent(
    backend: AcpSdkBackend,
    text: string,
    attachments: HermesAttachment[] | undefined,
    opts: {
        sessionId: string | undefined
        onNotice: (message: string) => void
    }
): Promise<PromptContent[] | null> {
    const refs: string[] = []
    const prompt: PromptContent[] = []
    let totalImageBytes = 0
    for (const attachment of attachments ?? []) {
        const { path, mimeType } = attachment
        const authorized = (identity: UploadFileIdentity) => isAuthorizedUploadFile(path, opts.sessionId, identity)
        try {
            if (!isPathWithinUploadDir(path, opts.sessionId)) throw new Error('invalid upload path')
            if (!isInlineImageAttachment(attachment) || !backend.supportsImagePrompts()) {
                const file = await open(path, 'r')
                try {
                    const info = await file.stat()
                    if (!info.isFile() || !authorized(info)) throw new Error('invalid upload path')
                    refs.push(`@${path}`)
                } finally {
                    await file.close()
                }
                continue
            }
            const data = await readBoundedAttachmentFile(path, MAX_UPLOAD_BYTES - totalImageBytes, authorized)
            totalImageBytes += data.length
            prompt.push({
                type: 'image',
                data: data.toString('base64'),
                mimeType: normalizeImageMimeType(mimeType)
            })
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            opts.onNotice(`Could not attach ${attachment.filename ?? path}: ${detail}`)
            return null
        }
    }
    prompt.unshift({ type: 'text', text: refs.length ? [refs.join(' '), text].filter(Boolean).join('\n\n') : text })
    return prompt
}
