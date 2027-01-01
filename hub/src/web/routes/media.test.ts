import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { jwtVerify } from 'jose'
import { FILE_RANGE_MAX_BYTES, type ReadFileRangeRequest } from '@hapi/protocol/apiTypes'
import type { Session, SyncEngine } from '../../sync/syncEngine'
import { createAuthMiddleware, type WebAppEnv } from '../middleware/auth'
import { signMediaToken, signWebJwt } from '../authTokens'
import { createMediaStreamRoutes, createMediaUrlRoutes, redactMediaToken } from './media'

const secret = new TextEncoder().encode('test-secret-that-is-long-enough')
const video = Buffer.from(Array.from({ length: FILE_RANGE_MAX_BYTES + 500 }, (_, i) => i % 251))

function setup() {
    const reads: ReadFileRangeRequest[] = []
    const file = { modified: 1 }
    const engine = {
        resolveSessionAccess: (id: string, namespace: string) => id === 's1' && namespace === 'default'
            ? { ok: true as const, sessionId: 's1', session: { id: 's1' } as Session }
            : { ok: false as const, reason: 'access-denied' as const },
        readFileRange: async (_id: string, request: ReadFileRangeRequest) => {
            reads.push(request)
            const bytes = video.subarray(request.offset, request.offset + request.length)
            return { success: true, content: bytes.toString('base64'), size: video.length, modified: file.modified }
        }
    } as unknown as SyncEngine
    const app = new Hono<WebAppEnv>()
    app.use('*', compress())
    app.route('/api', createMediaStreamRoutes(secret, () => engine))
    app.use('/api/*', createAuthMiddleware(secret))
    app.route('/api', createMediaUrlRoutes(secret, () => engine))
    return { app, reads, file }
}

async function getMediaUrl(app: Hono<WebAppEnv>): Promise<string> {
    const response = await app.request('/api/sessions/s1/media-url?path=clip.mp4', {
        headers: { authorization: `Bearer ${await signWebJwt(secret, 1, 'default')}` }
    })
    const body = await response.json() as { url: string; size: number }
    expect(body.size).toBe(video.length)
    return body.url
}

describe('media routes', () => {
    it('streams the whole file and single ranges without an auth header', async () => {
        const { app, reads } = setup()
        const url = await getMediaUrl(app)

        const whole = await app.request(url)
        expect(whole.status).toBe(200)
        expect(whole.headers.get('content-type')).toBe('video/mp4')
        expect(whole.headers.get('accept-ranges')).toBe('bytes')
        expect(Buffer.from(await whole.arrayBuffer()).equals(video)).toBe(true)
        expect(reads.every((read) => read.length <= FILE_RANGE_MAX_BYTES)).toBe(true)

        const part = await app.request(url, { headers: { range: 'bytes=100-199' } })
        expect(part.status).toBe(206)
        expect(part.headers.get('content-range')).toBe(`bytes 100-199/${video.length}`)
        expect(Buffer.from(await part.arrayBuffer()).equals(video.subarray(100, 200))).toBe(true)

        const tail = await app.request(url, { headers: { range: 'bytes=-10' } })
        expect(Buffer.from(await tail.arrayBuffer()).equals(video.subarray(-10))).toBe(true)

        const outside = await app.request(url, { headers: { range: `bytes=${video.length}-` } })
        expect(outside.status).toBe(416)
    })

    it('keeps media tokens and web tokens apart', async () => {
        const { app } = setup()
        const url = await getMediaUrl(app)
        const mediaToken = url.split('/').pop()!

        const asBearer = await app.request('/api/sessions/s1/media-url?path=other.mp4', {
            headers: { authorization: `Bearer ${mediaToken}` }
        })
        expect(asBearer.status).toBe(401)
        expect((await app.request(`/api/media/${await signWebJwt(secret, 1, 'default')}`)).status).toBe(401)

        const otherNamespace = await signMediaToken(secret, { sessionId: 's1', namespace: 'other', path: 'clip.mp4' })
        expect((await app.request(`/api/media/${otherNamespace}`)).status).toBe(404)
    })

    it('signs with a separate key and keeps the token out of logs', async () => {
        const url = await getMediaUrl(setup().app)
        // The voice WebSocket gate checks only the signature.
        await expect(jwtVerify(url.split('/').pop()!, secret)).rejects.toThrow()
        expect(redactMediaToken(`--> GET ${url}?download=a 206 3ms`)).toBe('--> GET /api/media/[redacted]?download=a 206 3ms')
    })

    it('does not serve a file that replaced the requested version', async () => {
        const { app, file } = setup()
        const requestUrl = async () => await (await app.request(
            `/api/sessions/s1/media-url?path=clip.mp4&version=${video.length}-1`,
            { headers: { authorization: `Bearer ${await signWebJwt(secret, 1, 'default')}` } }
        )).json() as { success: boolean; url: string; reason?: string }
        const { url } = await requestUrl()
        expect((await app.request(url)).status).toBe(200)

        file.modified = 2
        expect((await app.request(url)).status).toBe(404)
        expect(await requestUrl()).toMatchObject({ success: false, reason: 'file-changed' })
    })

    it('sends BMP ranges uncompressed', async () => {
        const token = await signMediaToken(secret, { sessionId: 's1', namespace: 'default', path: 'image.bmp' })
        const response = await setup().app.request(`/api/media/${token}`, {
            headers: { range: 'bytes=0-4095', 'accept-encoding': 'gzip' }
        })
        expect(response.headers.get('content-encoding')).toBeNull()
        expect(Buffer.from(await response.arrayBuffer()).equals(video.subarray(0, 4096))).toBe(true)
    })

    it('refuses files that could run scripts', async () => {
        const { app } = setup()
        const response = await app.request('/api/sessions/s1/media-url?path=page.html', {
            headers: { authorization: `Bearer ${await signWebJwt(secret, 1, 'default')}` }
        })
        expect(response.status).toBe(400)
    })
})
