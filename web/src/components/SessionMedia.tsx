import { useQuery } from '@tanstack/react-query'
import { useRef, useState, type SyntheticEvent } from 'react'
import { getPlayableMedia } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import { ImagePreview } from '@/components/ImagePreview'
import { Spinner } from '@/components/Spinner'
import { useTranslation } from '@/lib/use-translation'

/** Half the lifetime of a media URL on the hub, so the latest URL is always valid. */
const URL_REFRESH_MS = 2 * 60 * 60 * 1000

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
    // The element keeps its first URL, because a new one would restart playback.
    const [pinnedUrl, setPinnedUrl] = useState<string | null>(null)
    const [failedUrl, setFailedUrl] = useState<string | null>(null)
    const resumeAtRef = useRef(0)
    const query = useQuery({
        queryKey: ['session-media-url', sessionId, path, version],
        queryFn: () => api.getSessionMediaUrl(sessionId, path, version),
        staleTime: URL_REFRESH_MS,
        refetchInterval: URL_REFRESH_MS,
        // Polling pauses in a background tab, so catch up as soon as the user returns.
        refetchOnWindowFocus: true,
        gcTime: 0,
        retry: false
    })

    if (query.isPending) return <Spinner size="sm" />
    if (!query.data?.success) {
        // The machine may only be disconnected for a moment, so let the user ask again.
        return (
            <div className="flex items-center gap-2 text-sm text-[var(--app-hint)]">
                {t('media.unavailable')}
                <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching} className="text-xs text-[var(--app-link)] hover:underline disabled:opacity-60">
                    {t('media.displayed.retry')}
                </button>
            </div>
        )
    }

    const { url: latestUrl, size } = query.data
    const url = pinnedUrl ?? latestUrl
    const kind = getPlayableMedia(path)?.kind
    const pinUrl = () => setPinnedUrl(url)
    const onError = async (event: SyntheticEvent<HTMLElement>) => {
        const element = event.currentTarget
        resumeAtRef.current = element instanceof HTMLMediaElement ? element.currentTime : 0
        const wasLatest = url === latestUrl && Date.now() - query.dataUpdatedAt < URL_REFRESH_MS
        pinUrl()
        // Asking again also finds out whether the file is gone, which the player cannot tell.
        const latest = (await query.refetch()).data
        if (!latest?.success) {
            // A later retry has to use its own URL, because this one may have expired by then.
            setPinnedUrl(null)
            return
        }
        if (wasLatest || latest.url === url) {
            setFailedUrl(url)
            return
        }
        // The URL expired while the player stayed open: go on with a valid one.
        setPinnedUrl(latest.url)
    }
    const onLoadedMetadata = (event: SyntheticEvent<HTMLMediaElement>) => {
        pinUrl()
        if (resumeAtRef.current > 0) event.currentTarget.currentTime = resumeAtRef.current
        resumeAtRef.current = 0
    }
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
                    onLoadedMetadata={onLoadedMetadata}
                    onError={onError}
                    className="max-h-[min(28rem,60vh)] max-w-full rounded-xl"
                />
            ) : kind === 'audio' ? (
                <audio src={url} controls autoPlay={props.autoPlay} onLoadedMetadata={onLoadedMetadata} onError={onError} className="w-full min-w-[12rem]" />
            ) : (
                <ImagePreview
                    src={url}
                    fileName={fileName}
                    label={fileName}
                    fileSize={size}
                    imageClassName="max-h-[min(28rem,60vh)] max-w-full rounded-xl object-contain"
                    onThumbnailLoad={pinUrl}
                    onThumbnailError={onError}
                />
            )}
            <a href={`${latestUrl}?${new URLSearchParams({ download: fileName })}`} download={fileName} className="text-xs text-[var(--app-link)] hover:underline">
                {t('file.page.download')}
            </a>
        </div>
    )
}
