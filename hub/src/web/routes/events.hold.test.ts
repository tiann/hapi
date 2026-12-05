import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { SSEManager } from '../../sse/sseManager'
import { VisibilityTracker } from '../../visibility/visibilityTracker'
import type { WebAppEnv } from '../middleware/auth'
import { createEventsRoutes } from './events'

type Frame = { id: string | null; data: Record<string, unknown> }

/**
 * Reads a live stream in the background until it ends. `wait(n)` returns once
 * `n` frames arrived, or after two seconds of silence, whichever is first.
 */
function pump(response: Response) {
    const frames: Frame[] = []
    let ended = false
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const done = (async () => {
        let buffer = ''
        try {
            while (true) {
                const { done: streamDone, value } = await reader.read()
                if (streamDone) {
                    break
                }
                buffer += decoder.decode(value, { stream: true })
                let boundary = buffer.indexOf('\n\n')
                while (boundary >= 0) {
                    const raw = buffer.slice(0, boundary)
                    buffer = buffer.slice(boundary + 2)
                    boundary = buffer.indexOf('\n\n')
                    let id: string | null = null
                    let data = ''
                    for (const line of raw.split('\n')) {
                        if (line.startsWith('id:')) {
                            id = line.slice(3).trim()
                        } else if (line.startsWith('data:')) {
                            data += line.slice(5).trim()
                        }
                    }
                    if (data) {
                        frames.push({ id, data: JSON.parse(data) as Record<string, unknown> })
                    }
                }
            }
        } catch {
            // cancelled
        } finally {
            ended = true
        }
    })()
    const wait = async (count: number): Promise<void> => {
        const until = Date.now() + 2000
        while (frames.length < count && Date.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, 5))
        }
    }
    return { frames, wait, done, isEnded: () => ended, cancel: () => reader.cancel().catch(() => {}) }
}

function buildApp(manager: SSEManager, tracker: VisibilityTracker): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    app.use('*', async (c, next) => {
        c.set('namespace', 'ns-test')
        c.set('userId', 1)
        await next()
    })
    app.route('/api', createEventsRoutes(() => manager, () => null, () => tracker))
    return app
}

async function report(app: Hono<WebAppEnv>, subscriptionId: string, visibility: 'visible' | 'hidden'): Promise<Response> {
    return await app.request('/api/visibility', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ subscriptionId, visibility })
    })
}

const update = (sessionId: string) => ({ type: 'session-updated', sessionId, namespace: 'ns-test' }) as const

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('GET /api/events with hold', () => {
    // A heartbeat every 5 ms; a stream is ended at the first heartbeat after its page has been
    // hidden for 300 ms. A look at 100 ms is before that unless it is 200 ms late, one at 900 ms
    // after it unless the heartbeats are 600 ms late.
    function build() {
        const tracker = new VisibilityTracker()
        const manager = new SSEManager(5, tracker, { holdCloseMs: 300 })
        return { app: buildApp(manager, tracker), manager }
    }

    /** What the page was sent, without the heartbeats. */
    const content = (stream: ReturnType<typeof pump>) =>
        stream.frames.filter((frame) => frame.data.type !== 'heartbeat').map((frame) => frame.data.sessionId ?? frame.data.type)

    it('ends a stream once its page has been hidden for a while', async () => {
        const { app, manager } = build()

        const res = await app.request('/api/events?all=true&visibility=visible&hold=true')
        const stream = pump(res)
        await stream.wait(1)
        const { subscriptionId } = stream.frames[0]!.data.data as { subscriptionId: string }

        expect((await report(app, subscriptionId, 'hidden')).status).toBe(200)
        // Until the stream is ended the page gets what it always got.
        manager.broadcast(update('s1'))
        await stream.wait(2)

        await stream.done
        expect(stream.isEnded()).toBe(true)
        expect(content(stream)).toEqual(['connection-changed', 's1'])
        // Gone from the hub too: a later report for it is not known any more.
        expect(manager.hasSubscription(subscriptionId)).toBe(false)
        expect((await report(app, subscriptionId, 'visible')).status).toBe(404)
    })

    it('keeps a stream whose page came back before that', async () => {
        const { app, manager } = build()

        const res = await app.request('/api/events?all=true&visibility=visible&hold=true')
        const stream = pump(res)
        await stream.wait(1)
        const { subscriptionId } = stream.frames[0]!.data.data as { subscriptionId: string }

        expect((await report(app, subscriptionId, 'hidden')).status).toBe(200)
        await pause(100)
        expect((await report(app, subscriptionId, 'visible')).status).toBe(200)
        await pause(800)
        expect(stream.isEnded()).toBe(false)

        // The same stream, still live.
        manager.broadcast(update('s2'))
        await stream.wait(stream.frames.length + 1)
        expect(content(stream)).toEqual(['connection-changed', 's2'])
        stream.cancel()
    })

    it('ends a stream that connected while its page was hidden', async () => {
        const { app } = build()

        const res = await app.request('/api/events?all=true&visibility=hidden&hold=true')
        const stream = pump(res)
        await stream.wait(1)

        await stream.done
        expect(stream.isEnded()).toBe(true)
        expect(content(stream)).toEqual(['connection-changed'])
    })

    it('keeps a stream that did not ask for hold while its page is hidden, as before', async () => {
        const { app, manager } = build()

        const res = await app.request('/api/events?all=true&visibility=visible')
        const stream = pump(res)
        await stream.wait(1)
        const { subscriptionId } = stream.frames[0]!.data.data as { subscriptionId: string }

        expect((await report(app, subscriptionId, 'hidden')).status).toBe(200)
        manager.broadcast(update('s1'))
        await stream.wait(2)
        await pause(1000)
        expect(stream.isEnded()).toBe(false)
        expect(content(stream)).toEqual(['connection-changed', 's1'])
        stream.cancel()
    })
})
