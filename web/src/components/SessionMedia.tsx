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
    /** Plays the file only if it is still this version. */
    version?: string
    fileName: string
    autoPlay?: boolean
}) {
    const { api, sessionId, path, version, fileName } = props
    const { t } = useTranslation()
    const [failed, setFailed] = useState(false)
    const query = useQuery({
        queryKey: ['session-media-url', sessionId, path, version],
        queryFn: () => api.getSessionMediaUrl(sessionId, path, version),
        // A new URL restarts playback, so ask for one only after a failure.
        staleTime: Infinity,
        gcTime: 0,
        retry: false
    })
    const retryButton = (
        <button
            type="button"
            onClick={() => void query.refetch().then(() => setFailed(false))}
            disabled={query.isFetching}
            className="text-xs text-[var(--app-link)] hover:underline disabled:opacity-60"
        >
            {t('media.displayed.retry')}
        </button>
    )

    if (query.isPending) return <Spinner size="sm" />
    if (query.isError || !query.data.success) {
        return (
            <div className="flex items-center gap-2 text-sm text-[var(--app-hint)]">
                {t('media.unavailable')}
                {retryButton}
            </div>
        )
    }

    const { url, size } = query.data
    const kind = getPlayableMedia(path)?.kind
    const onError = () => {
        setFailed(true)
        // The player cannot tell a missing file from an unsupported one, so ask the hub.
        void query.refetch()
    }
    return (
        <div className="flex flex-col items-start gap-2">
            {failed ? (
                <div className="flex items-center gap-2 text-sm text-[var(--app-hint)]">
                    {t('media.unplayable')}
                    {retryButton}
                </div>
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
                    fromHub
                />
            )}
            <a href={`${url}?${new URLSearchParams({ download: fileName })}`} download={fileName} className="text-xs text-[var(--app-link)] hover:underline">
                {t('file.page.download')}
            </a>
        </div>
    )
}
