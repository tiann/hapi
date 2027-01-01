import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { isHeicImage } from '@hapi/protocol'

type ImageErrorHandler = (event: SyntheticEvent<HTMLImageElement>) => void

/** Matches the CLI limit for media shown in chat. */
const MAX_HEIC_BYTES = 25 * 1024 * 1024

async function decodeHeic(src: string): Promise<Blob | null> {
    const response = await fetch(src)
    // The size is known up front, so a huge file is never read into memory.
    if (!response.ok || Number(response.headers.get('content-length')) > MAX_HEIC_BYTES) {
        await response.body?.cancel()
        return null
    }
    const bytes = await response.arrayBuffer()
    // `data:` responses report no size, so check the bytes as well.
    if (bytes.byteLength > MAX_HEIC_BYTES || !isHeicImage(new Uint8Array(bytes))) return null
    // The decoder is about 3 MB, so load it only when a HEIC image needs it.
    const { heicTo } = await import('heic-to/csp')
    return await heicTo({ blob: new Blob([bytes]), type: 'image/jpeg', quality: 0.92 })
}

const running = new Map<string, Promise<Blob | null>>()

/**
 * Convert a HEIC source to JPEG, or return null when it is not HEIC or cannot be
 * decoded. A thumbnail and the fullscreen viewer share a conversion that is still running.
 */
function convertHeic(src: string): Promise<Blob | null> {
    const shared = running.get(src)
    if (shared) return shared

    const conversion = decodeHeic(src).catch(() => null).finally(() => running.delete(src))
    running.set(src, conversion)
    return conversion
}

/**
 * Only Safari decodes HEIC natively. Elsewhere, when an <img> fails on in-page
 * HEIC data (`data:` or `blob:`), decode it in the browser and swap the source.
 * `fromHub` allows the same for a media URL. Other URLs are never fetched, because
 * that would tell a remote image host where HAPI runs.
 * `onError` runs only when the image cannot be shown at all.
 */
export function useHeicFallback(src: string, onError?: ImageErrorHandler, fromHub = false) {
    const [converted, setConverted] = useState<{ src: string; blob: Blob } | null>(null)
    const [objectUrl, setObjectUrl] = useState<{ src: string; url: string } | null>(null)
    const [convertingSrc, setConvertingSrc] = useState<string | null>(null)
    const srcRef = useRef(src)
    const onErrorRef = useRef(onError)
    onErrorRef.current = onError

    useEffect(() => {
        srcRef.current = src
        return () => {
            srcRef.current = ''
            setConvertingSrc(null)
            setConverted(null)
        }
    }, [src])

    useEffect(() => {
        if (!converted) return
        const url = URL.createObjectURL(converted.blob)
        setObjectUrl({ src: converted.src, url })
        return () => {
            URL.revokeObjectURL(url)
            setObjectUrl(null)
        }
    }, [converted])

    const url = objectUrl?.src === src ? objectUrl.url : null

    const handleError = useCallback<ImageErrorHandler>((event) => {
        if (url || !(/^(?:data|blob):/i.test(src) || (fromHub && src.includes('/api/media/')))) {
            onErrorRef.current?.(event)
            return
        }
        setConvertingSrc(src)
        void convertHeic(src).then((blob) => {
            if (srcRef.current !== src) return
            setConvertingSrc(null)
            if (blob) {
                setConverted({ src, blob })
            } else {
                onErrorRef.current?.(event)
            }
        })
    }, [src, url, fromHub])

    return { src: url ?? src, converting: convertingSrc === src, onError: handleError }
}
