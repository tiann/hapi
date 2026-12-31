import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from 'react'
import { isHeicImage } from '@hapi/protocol'

type ImageErrorHandler = (event: SyntheticEvent<HTMLImageElement>) => void

/** Matches the CLI limit for media shown in chat. */
const MAX_HEIC_BYTES = 25 * 1024 * 1024

async function decodeHeic(src: string): Promise<Blob | null> {
    const response = await fetch(src)
    // `blob:` responses report the size up front, so a huge file is never read into memory.
    if (Number(response.headers.get('content-length')) > MAX_HEIC_BYTES) return null
    const bytes = await response.arrayBuffer()
    if (!isHeicImage(new Uint8Array(bytes))) return null
    // The decoder is about 3 MB, so load it only when a HEIC image needs it.
    const { heicTo } = await import('heic-to/csp')
    return await heicTo({ blob: new Blob([bytes]), type: 'image/jpeg', quality: 0.92 })
}

const MAX_CACHED_CONVERSIONS = 8
const conversions = new Map<string, Promise<Blob | null>>()
const finishedSources: string[] = []

/**
 * Convert a HEIC source to JPEG, or return null when it is not HEIC or cannot be
 * decoded. Recent conversions are kept so that a thumbnail, the fullscreen viewer
 * and a remounted image share one decode.
 */
function convertHeic(src: string): Promise<Blob | null> {
    const cached = conversions.get(src)
    if (cached) return cached

    const conversion = decodeHeic(src).catch(() => null)
    conversions.set(src, conversion)
    void conversion.then((blob) => {
        // Do not keep failures: loading the decoder can succeed on a later attempt.
        if (!blob) {
            conversions.delete(src)
            return
        }
        // Only finished conversions count toward the limit; running ones stay shared.
        finishedSources.push(src)
        if (finishedSources.length > MAX_CACHED_CONVERSIONS) {
            conversions.delete(finishedSources.shift()!)
        }
    })
    return conversion
}

/**
 * Only Safari decodes HEIC natively. Elsewhere, when an <img> fails on in-page
 * HEIC data (`data:` or `blob:`), decode it in the browser and swap the source.
 * `onError` runs only when the image cannot be shown at all.
 */
export function useHeicFallback(src: string, onError?: ImageErrorHandler) {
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
        if (url || !/^(?:data|blob):/i.test(src)) {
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
    }, [src, url])

    return { src: url ?? src, converting: convertingSrc === src, onError: handleError }
}
