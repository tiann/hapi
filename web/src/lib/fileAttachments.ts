import type { UploadFileResponse } from '@/types/api'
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

/** Browsers report HEIC with an empty or generic type when the system does not know the format. */
export function getFileMimeType(file: File): string {
    const type = file.type || GENERIC_MIME_TYPE
    return type === GENERIC_MIME_TYPE && /\.hei[cf]$/i.test(file.name) ? 'image/heic' : type
}
