import type { AttachmentMetadata } from '@/api/types'
import type { AcpSdkBackend } from '@/agent/backends/acp'
import type { PromptContent } from '@/agent/types'
import { MAX_UPLOAD_BYTES } from '@/modules/common/attachmentLimits'
import { readBoundedAttachmentFile } from '@/modules/common/attachmentFile'
import {
    isAuthorizedUploadFile,
    isPathWithinUploadDir,
    type UploadFileIdentity
} from '@/modules/common/handlers/uploads'
import type { MuseaiImageAttachment } from '../types'

/** MIME types eligible for inline ACP image blocks when the agent advertises image prompts. */
const INLINE_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/** Whether the attachment can be upgraded to an ACP image content block
 * (png/jpeg/webp/gif only). museai-acp currently reports image=false, so these
 * fall back to @path text via supportsImagePrompts(). */
export function isInlineImageAttachment(attachment: AttachmentMetadata): boolean {
    const mimeType = attachment.mimeType?.toLowerCase().trim()
    if (!mimeType) return false
    return INLINE_IMAGE_MIME_TYPES.has(mimeType) || mimeType === 'image/jpg'
}

function normalizeImageMimeType(mimeType: string): string {
    const normalized = mimeType.toLowerCase().trim()
    return normalized === 'image/jpg' ? 'image/jpeg' : normalized
}

/** Extract the image attachments that should ride a queued turn's mode. */
export function museaiImageAttachmentsFor(
    attachments: AttachmentMetadata[] | undefined
): { imageAttachments?: MuseaiImageAttachment[] } {
    const images = (attachments ?? [])
        .filter((attachment) => isInlineImageAttachment(attachment))
        .map((attachment) => ({
            path: attachment.path,
            mimeType: attachment.mimeType,
            ...(attachment.filename ? { filename: attachment.filename } : {})
        }))
    return images.length > 0 ? { imageAttachments: images } : {}
}

/**
 * Text form of a user turn: NON-image attachments keep the @path reference
 * form (the model can read them with its own file tools). Inline-capable
 * images are excluded here and travel as mode metadata instead, so they are
 * never duplicated as both a path reference and a content block.
 */
export function formatMuseaiUserMessage(
    text: string,
    attachments: AttachmentMetadata[] | undefined
): string {
    const refs = (attachments ?? [])
        .filter((attachment) => !isInlineImageAttachment(attachment))
        .map((attachment) => `@${attachment.path}`)
        .join(' ')
    if (!refs) return text
    return text ? `${refs}\n\n${text}` : refs
}

/**
 * Build the ACP prompt content for one Muse.ai turn.
 *
 * Image attachments become `{type:'image', data, mimeType}` blocks only when
 * the backend advertises `promptCapabilities.image` (museai-acp does not today).
 * Otherwise images fall back to `@path` text so the model can still reference them.
 */
export async function buildMuseaiPromptContent(
    backend: AcpSdkBackend,
    text: string,
    imageAttachments: MuseaiImageAttachment[] | undefined,
    opts: {
        sessionId: string | undefined
        onNotice: (message: string) => void
    }
): Promise<PromptContent[]> {
    const images = imageAttachments ?? []
    if (images.length === 0) {
        return [{ type: 'text', text }]
    }
    if (!backend.supportsImagePrompts()) {
        const refs = images.map((image) => `@${image.path}`).join(' ')
        return [{ type: 'text', text: text ? `${refs}\n\n${text}` : refs }]
    }

    const prompt: PromptContent[] = [{ type: 'text', text }]
    let totalImageBytes = 0
    for (const image of images) {
        try {
            if (!isPathWithinUploadDir(image.path, opts.sessionId)) {
                throw new Error('invalid upload path')
            }
            const data = await readBoundedAttachmentFile(
                image.path,
                MAX_UPLOAD_BYTES - totalImageBytes,
                (identity: UploadFileIdentity) =>
                    isAuthorizedUploadFile(image.path, opts.sessionId, identity)
            )
            totalImageBytes += data.length
            prompt.push({
                type: 'image',
                data: data.toString('base64'),
                mimeType: normalizeImageMimeType(image.mimeType)
            })
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            opts.onNotice(`Could not attach image ${image.filename ?? image.path}: ${detail}`)
        }
    }
    return prompt
}
