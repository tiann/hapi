import { Hono } from 'hono'
import { z } from 'zod'
import { getPlayableMedia } from '@hapi/protocol'
import { FILE_RANGE_MAX_BYTES, getFileVersion, type MediaUrlResponse } from '@hapi/protocol/apiTypes'
import { RpcTargetMissingError } from '../../sync/rpcGateway'
import type { SyncEngine } from '../../sync/syncEngine'
import { MEDIA_TOKEN_TTL_SECONDS, signMediaToken, verifyMediaToken } from '../authTokens'
import type { WebAppEnv } from '../middleware/auth'
import { requireSessionFromParam, requireSyncEngine } from './guards'

const mediaPathSchema = z.object({ path: z.string().min(1), version: z.string().optional() })

/** The token in a media URL is a credential, so request logs must not contain it. */
export function redactMediaToken(line: string): string {
    return line.replace(/(\/api\/media\/)[^\s?]+/g, '$1[redacted]')
}

type ByteRange = { start: number; end: number }

/** Null means "send the whole file": no range, or a form this route does not support. */
export function parseByteRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
    const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '')
    if (!match || (!match[1] && !match[2])) return null
    if (!match[1]) {
        const suffix = Number(match[2])
        return suffix === 0 || size === 0 ? 'unsatisfiable' : { start: Math.max(0, size - suffix), end: size - 1 }
    }
    const start = Number(match[1])
    const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
    if (match[2] && Number(match[2]) < start) return null
    return start >= size ? 'unsatisfiable' : { start, end }
}

/** Authenticated: exchange a file path for a URL that a `<video>` element can load. */
export function createMediaUrlRoutes(jwtSecret: Uint8Array, getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/sessions/:id/media-url', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const sessionResult = requireSessionFromParam(c, engine)
        if (sessionResult instanceof Response) return sessionResult

        const parsed = mediaPathSchema.safeParse(c.req.query())
        if (!parsed.success || !getPlayableMedia(parsed.data.path)) {
            return c.json({ error: 'Invalid media path' }, 400)
        }

        const { path, version } = parsed.data
        const { sessionId } = sessionResult
        try {
            const file = await engine.readFileRange(sessionId, { path, offset: 0, length: 0 })
            if (!file.success || file.size === undefined) {
                return c.json<MediaUrlResponse>({
                    success: false,
                    error: file.error ?? 'Failed to read file',
                    ...(file.reason ? { reason: file.reason } : {})
                })
            }
            if (version && version !== getFileVersion(file)) {
                return c.json<MediaUrlResponse>({ success: false, error: 'File has changed', reason: 'file-changed' })
            }
            const token = await signMediaToken(jwtSecret, { sessionId, namespace: c.get('namespace'), path, version })
            return c.json<MediaUrlResponse>({ success: true, url: `/api/media/${token}`, size: file.size })
        } catch (error) {
            return c.json<MediaUrlResponse>({
                success: false,
                error: error instanceof Error ? error.message : String(error),
                ...(error instanceof RpcTargetMissingError ? { reason: 'session-unavailable' as const } : {})
            })
        }
    })

    return app
}

/**
 * Mounted before the auth middleware because media elements cannot send an
 * Authorization header. The token in the URL allows reading one file.
 */
export function createMediaStreamRoutes(jwtSecret: Uint8Array, getSyncEngine: () => SyncEngine | null): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.get('/media/:token', async (c) => {
        const claims = await verifyMediaToken(jwtSecret, c.req.param('token'))
        const media = claims && getPlayableMedia(claims.path)
        if (!claims || !media) return c.json({ error: 'Invalid media token' }, 401)

        const engine = getSyncEngine()
        if (!engine) return c.json({ error: 'Not connected' }, 503)
        const access = engine.resolveSessionAccess(claims.sessionId, claims.namespace)
        if (!access.ok) return c.json({ error: 'Session not found' }, 404)

        const read = async (offset: number, length: number) => {
            const file = await engine.readFileRange(access.sessionId, { path: claims.path, offset, length })
            if (!file.success || file.size === undefined) throw new Error(file.error ?? 'Failed to read file')
            return { size: file.size, modified: file.modified, bytes: Buffer.from(file.content ?? '', 'base64') }
        }

        let file: Awaited<ReturnType<typeof read>>
        try {
            file = await read(0, 0)
        } catch {
            return c.json({ error: 'File is not available' }, 404)
        }

        const { size, modified } = file
        const version = getFileVersion(file)
        if (claims.version && claims.version !== version) return c.json({ error: 'File has changed' }, 404)
        const etag = `"${version}"`
        const headers: Record<string, string> = {
            'Accept-Ranges': 'bytes',
            // `no-transform` also stops the hub from compressing a range, which would break its offsets.
            'Cache-Control': `private, no-transform, max-age=${MEDIA_TOKEN_TTL_SECONDS}`,
            'Content-Type': media.mimeType,
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            ETag: etag
        }
        const downloadName = c.req.query('download')
        if (downloadName) {
            headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`
        }

        const ifRange = c.req.header('if-range')
        const range = ifRange && ifRange !== etag ? null : parseByteRange(c.req.header('range'), size)
        if (range === 'unsatisfiable') {
            return c.body(null, 416, { ...headers, 'Content-Range': `bytes */${size}` })
        }

        let offset = range?.start ?? 0
        const end = range?.end ?? size - 1
        headers['Content-Length'] = String(end - offset + 1)
        if (range) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`
        if (c.req.raw.method === 'HEAD') return c.body(null, range ? 206 : 200, headers)

        // One piece is requested only when the browser wants more, so a paused video stops reading.
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                if (offset > end) {
                    controller.close()
                    return
                }
                try {
                    const next = await read(offset, Math.min(FILE_RANGE_MAX_BYTES, end - offset + 1))
                    if (next.bytes.length === 0 || next.size !== size || next.modified !== modified) {
                        throw new Error('File changed while reading')
                    }
                    offset += next.bytes.length
                    controller.enqueue(next.bytes)
                } catch (error) {
                    controller.error(error)
                }
            }
        }, { highWaterMark: 0 })
        return c.body(body, range ? 206 : 200, headers)
    })

    return app
}
