import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { getPlayableMedia } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { ImagePreview } from '@/components/ImagePreview'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'

/** Shows a video, audio or image file from the session's machine, streamed as needed. */
export function SessionMedia(props: {
    api: ApiClient
    sessionId: string
    path: string
    fileName: string
    autoPlay?: boolean
}) {
    const { api, sessionId, path, fileName } = props
    const { t } = useTranslation()
    const [failedUrl, setFailedUrl] = useState<string | null>(null)
    const query = useQuery({
        queryKey: ['session-media-url', sessionId, path],
        queryFn: () => api.getSessionMediaUrl(sessionId, path),
        // Keep the URL for as long as the element is on screen, so playback is never restarted.
        staleTime: Infinity,
        gcTime: 0,
        retry: false
    })

    if (query.isPending) return <Spinner size="sm" />
    if (!query.data?.success) {
        return <div className="text-sm text-[var(--app-hint)]">{t('media.unavailable')}</div>
    }

    const { url, size } = query.data
    const kind = getPlayableMedia(path)?.kind
    const onError = () => setFailedUrl(url)
    return (
        <div className="flex flex-col items-start gap-2">
            {failedUrl === url ? (
                <div className="text-sm text-[var(--app-hint)]">{t('media.unplayable')}</div>
            ) : kind === 'video' ? (
                <video
                    src={url}
                    controls
                    playsInline
                    autoPlay={props.autoPlay}
                    onError={onError}
                    className="max-h-[min(28rem,60vh)] max-w-full rounded-xl"
                />
            ) : kind === 'audio' ? (
                <audio src={url} controls autoPlay={props.autoPlay} onError={onError} className="w-full min-w-[12rem]" />
            ) : (
                <ImagePreview
                    src={url}
                    fileName={fileName}
                    label={fileName}
                    fileSize={size}
                    imageClassName="max-h-[min(28rem,60vh)] max-w-full rounded-xl object-contain"
                    onThumbnailError={onError}
                />
            )}
            <a href={`${url}?${new URLSearchParams({ download: fileName })}`} download={fileName} className="text-xs text-[var(--app-link)] hover:underline">
                {t('file.page.download')}
            </a>
        </div>
    )
}
