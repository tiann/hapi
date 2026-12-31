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

/** Browsers leave `type` empty for formats the system does not know, such as HEIC on some desktops. */
export function getFileMimeType(file: File): string {
    return file.type || resolveImageMimeType(file.name) || 'application/octet-stream'
}
