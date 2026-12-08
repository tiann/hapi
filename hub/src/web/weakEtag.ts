import { createHash } from 'node:crypto'
import type { Context } from 'hono'

/**
 * Compute a compact weak ETag (`W/"<sha256-base64url>"`) for a read-only JSON
 * payload. Weak ETags remain valid across content-coding transformations (e.g.
 * gzip) per RFC 9110 §8.8.3.2.
 */
export function computeWeakEtag(payload: string | Uint8Array): string {
    const digest = createHash('sha256').update(payload).digest('base64url').slice(0, 22)
    return `W/"${digest}"`
}

/**
 * RFC 9110 §13.1.2 weak comparison of an `If-None-Match` header against a
 * weak or strong ETag. Supports comma-separated lists, `*`, and optional `W/`.
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
    if (!header) {
        return false
    }
    const normalized = etag.replace(/^W\//, '')
    return header.split(',').some((candidate) => {
        const trimmed = candidate.trim()
        return trimmed === '*' || trimmed.replace(/^W\//, '') === normalized
    })
}

export type WeakEtagJsonOptions = {
    /**
     * Optional semantic payload used solely for ETag calculation. Useful when
     * the wire response contains volatile metadata (e.g. `serverTime` or
     * monotonic watermarks) that should not invalidate conditional requests
     * while the underlying resource is unchanged.
     */
    etagSource?: unknown
    /** Defaults to `no-cache` so clients always revalidate with `If-None-Match`. */
    cacheControl?: string
}

/**
 * Respond with JSON and a weak `ETag` + `Cache-Control: no-cache`, returning
 * `304 Not Modified` with an empty body when the request's `If-None-Match`
 * header matches.
 */
export function jsonWithWeakEtag(
    c: Context,
    body: unknown,
    options?: WeakEtagJsonOptions
): Response {
    const serializedBody = JSON.stringify(body)
    const etagPayload = options?.etagSource !== undefined
        ? JSON.stringify(options.etagSource)
        : serializedBody
    const etag = computeWeakEtag(etagPayload)
    const cacheControl = options?.cacheControl ?? 'no-cache'

    if (ifNoneMatchMatches(c.req.header('If-None-Match'), etag)) {
        return c.body(null, 304, {
            ETag: etag,
            'Cache-Control': cacheControl
        })
    }

    return c.body(serializedBody, 200, {
        'Content-Type': 'application/json; charset=UTF-8',
        ETag: etag,
        'Cache-Control': cacheControl
    })
}
