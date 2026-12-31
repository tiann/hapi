import type { UploadFileResponse } from '@/types/api'
import { resolveImageMimeType } from '@/lib/file-markdown-preview'
import { randomId } from '@/lib/randomId'

export type FileAttachment = {
    id: string
    file: File
    status: 'uploading' | 'complete' | 'error'
    path?: string
    error?: string
}

export type UploadFunction = (file: File) => Promise<UploadFileResponse>

export function createFileAttachment(file: File): FileAttachment {
    return {
        id: randomId(),
        file,
        status: 'uploading'
    }
}

export function isImageMimeType(mimeType: string): boolean {
    return mimeType.startsWith('image/')
}

const GENERIC_MIME_TYPE = 'application/octet-stream'

/** Browsers give formats the system does not know, such as HEIC on some desktops, an empty or generic type. */
export function getFileMimeType(file: File): string {
    if (file.type && file.type !== GENERIC_MIME_TYPE) return file.type
    return resolveImageMimeType(file.name) ?? GENERIC_MIME_TYPE
}
