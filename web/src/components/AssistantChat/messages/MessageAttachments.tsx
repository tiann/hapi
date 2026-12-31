import { useState } from 'react'
import { getPlayableMedia } from '@hapi/protocol'
import type { AttachmentMetadata } from '@/types/api'
import { useHappyChatContext } from '@/components/AssistantChat/context'
import { FileIcon } from '@/components/FileIcon'
import { ArrowRightIcon } from '@/components/icons'
import { isImageMimeType } from '@/lib/fileAttachments'
import { ImagePreview } from '@/components/ImagePreview'
import { SessionMedia } from '@/components/SessionMedia'

function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function ImageAttachment(props: { attachment: AttachmentMetadata }) {
    const { attachment } = props
    return (
        <ImagePreview
            src={attachment.previewUrl ?? ''}
            fileName={attachment.filename}
            label={attachment.filename}
            fileSize={attachment.size}
            buttonClassName="relative overflow-hidden rounded-lg text-left cursor-zoom-in"
            imageClassName="max-h-48 max-w-full object-contain"
            caption={(
                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent px-2 py-1.5">
                    <span className="text-xs text-white/90 line-clamp-1">
                        {attachment.filename}
                    </span>
                </div>
            )}
        />
    )
}

function FileAttachment(props: { attachment: AttachmentMetadata }) {
    const { attachment } = props
    const { api, sessionId } = useHappyChatContext()
    const [open, setOpen] = useState(false)
    const playable = Boolean(attachment.path && getPlayableMedia(attachment.path))
    const content = (
        <>
            <FileIcon fileName={attachment.filename} size={24} />
            <div className="min-w-0 flex-1">
                <div className="truncate text-base font-medium text-[var(--app-fg)]">
                    {attachment.filename}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    {formatFileSize(attachment.size)}
                </div>
            </div>
        </>
    )
    const className = 'flex w-full items-center gap-2 rounded-lg bg-[var(--app-bg)] px-3 py-2 text-left'
    if (!playable) return <div className={className}>{content}</div>
    return (
        <div className="flex flex-col gap-2">
            {/* Nothing is downloaded until the user opens the file. */}
            <button type="button" className={className} aria-expanded={open} onClick={() => setOpen(!open)}>
                {content}
                <ArrowRightIcon className={`h-4 w-4 shrink-0 text-[var(--app-hint)] transition-transform ${open ? 'rotate-90' : ''}`} />
            </button>
            {open ? (
                <SessionMedia api={api} sessionId={sessionId} path={attachment.path} fileName={attachment.filename} autoPlay />
            ) : null}
        </div>
    )
}

export function MessageAttachments(props: { attachments: AttachmentMetadata[] }) {
    const { attachments } = props
    if (!attachments || attachments.length === 0) return null

    const images = attachments.filter(a => isImageMimeType(a.mimeType) && a.previewUrl)
    const files = attachments.filter(a => !isImageMimeType(a.mimeType) || !a.previewUrl)

    return (
        <div className="mt-2 flex flex-col gap-2">
            {images.length > 0 && (
                <div
                    className="hapi-share-media-grid flex flex-wrap gap-2"
                    data-hapi-image-count={images.length}
                >
                    {images.map(attachment => (
                        <ImageAttachment key={attachment.id} attachment={attachment} />
                    ))}
                </div>
            )}
            {files.length > 0 && (
                <div className="flex flex-col gap-1.5">
                    {files.map(attachment => (
                        <FileAttachment key={attachment.id} attachment={attachment} />
                    ))}
                </div>
            )}
        </div>
    )
}
