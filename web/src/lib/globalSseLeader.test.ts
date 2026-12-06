import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    createGlobalSseCoordinator,
    isGlobalSseSharingSupported,
    LEADER_HEARTBEAT_INTERVAL_MS,
    LEADER_STALE_TIMEOUT_MS,
    type GlobalSseRole
} from './globalSseLeader'

class FakeBroadcastChannel {
    static channels = new Map<string, Set<FakeBroadcastChannel>>()
    readonly name: string
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null
    closed = false

    constructor(name: string) {
        this.name = name
        let set = FakeBroadcastChannel.channels.get(name)
        if (!set) {
            set = new Set()
            FakeBroadcastChannel.channels.set(name, set)
        }
        set.add(this)
    }

    postMessage(data: unknown): void {
        if (this.closed) return
        const peers = FakeBroadcastChannel.channels.get(this.name)
        if (!peers) return
        for (const peer of [...peers]) {
            if (peer === this || peer.closed) continue
            peer.onmessage?.({ data } as MessageEvent<unknown>)
        }
    }

    close(): void {
        this.closed = true
        FakeBroadcastChannel.channels.get(this.name)?.delete(this)
    }

    static reset(): void {
        FakeBroadcastChannel.channels.clear()
    }
}

type QueuedLockRequest = {
    callback: (lock: Lock | null) => Promise<unknown> | unknown
    resolve: (value: unknown) => void
    reject: (reason: unknown) => void
    aborted: boolean
}

class FakeLockManager {
    private holders = new Map<string, { id: number; done: Promise<void> }>()
    private queues = new Map<string, QueuedLockRequest[]>()
    private seq = 0

    request(
        name: string,
        optionsOrCallback: LockOptions | ((lock: Lock | null) => Promise<unknown> | unknown),
        maybeCallback?: (lock: Lock | null) => Promise<unknown> | unknown
    ): Promise<unknown> {
        const options: LockOptions = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
        const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!

        if (options.steal) {
            // Stealing supersedes the current holder immediately.
            this.holders.delete(name)
            return this.grant(name, callback)
        }

        if (options.ifAvailable) {
            if (this.holders.has(name)) {
                return Promise.resolve().then(() => callback(null))
            }
            return this.grant(name, callback)
        }

        if (!this.holders.has(name)) {
            return this.grant(name, callback)
        }

        return new Promise((resolve, reject) => {
            const entry: QueuedLockRequest = { callback, resolve, reject, aborted: false }
            let queue = this.queues.get(name)
            if (!queue) {
                queue = []
                this.queues.set(name, queue)
            }
            queue.push(entry)

            if (options.signal) {
                const onAbort = () => {
                    entry.aborted = true
                    const idx = queue!.indexOf(entry)
                    if (idx >= 0) queue!.splice(idx, 1)
                    reject(new DOMException('Lock request aborted', 'AbortError'))
                }
                if (options.signal.aborted) {
                    onAbort()
                } else {
                    options.signal.addEventListener('abort', onAbort, { once: true })
                }
            }
        })
    }

    private grant(name: string, callback: (lock: Lock | null) => Promise<unknown> | unknown): Promise<unknown> {
        const holderId = ++this.seq
        let resolveDone!: () => void
        const done = new Promise<void>((r) => { resolveDone = r })
        this.holders.set(name, { id: holderId, done })

        const lock: Lock = { name, mode: 'exclusive' }
        const resultPromise = Promise.resolve().then(() => callback(lock))
        void resultPromise.finally(() => {
            if (this.holders.get(name)?.id === holderId) {
                this.holders.delete(name)
                this.dispatchNext(name)
            }
            resolveDone()
        })
        return resultPromise
    }

    private dispatchNext(name: string): void {
        const queue = this.queues.get(name)
        if (!queue) return
        while (queue.length > 0) {
            const next = queue.shift()!
            if (next.aborted) continue
            void this.grant(name, next.callback).then(next.resolve, next.reject)
            return
        }
    }
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i++) {
        await Promise.resolve()
    }
}

describe('globalSseLeader', () => {
    let lockManager: FakeLockManager

    beforeEach(() => {
        vi.useFakeTimers()
        FakeBroadcastChannel.reset()
        lockManager = new FakeLockManager()
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
        vi.useRealTimers()
        FakeBroadcastChannel.reset()
        // Restore navigator.locks cleanup
        try {
            delete (navigator as unknown as { locks?: unknown }).locks
        } catch {
            // ignore
        }
    })

    function installBrowserPrimitives() {
        vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
        Object.defineProperty(navigator, 'locks', {
            value: lockManager,
            configurable: true
        })
    }

    it('detects support gracefully when navigator.locks or BroadcastChannel is unavailable', () => {
        expect(isGlobalSseSharingSupported()).toBe(false)

        vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel)
        expect(isGlobalSseSharingSupported()).toBe(false)

        Object.defineProperty(navigator, 'locks', {
            value: lockManager,
            configurable: true
        })
        expect(isGlobalSseSharingSupported()).toBe(true)
    })

    it('elects one Leader and forwards events and connection state to Followers', async () => {
        installBrowserPrimitives()
        const roles1: GlobalSseRole[] = []
        const roles2: GlobalSseRole[] = []
        const forwardedEvents: Array<{ rawData: string; lastEventId?: string }> = []
        const forwardedConnects: Array<{ subscriptionId: string | null; resumed: boolean }> = []
        const forwardedDisconnects: string[] = []

        const tab1 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles1.push(r),
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()
        expect(tab1.role).toBe('leader')
        expect(roles1).toEqual(['leader'])

        tab1.broadcastConnect('sub-1', false)

        const tab2 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles2.push(r),
            onForwardedEvent: (rawData, lastEventId) => forwardedEvents.push({ rawData, lastEventId }),
            onForwardedConnect: (info) => forwardedConnects.push(info),
            onForwardedDisconnect: (reason) => forwardedDisconnects.push(reason)
        })
        await flushMicrotasks()

        expect(tab2.role).toBe('follower')
        expect(roles2).toEqual(['follower'])
        // Follower learns the leader is already connected via follower-hello -> leader-heartbeat reply.
        expect(forwardedConnects).toEqual([{ subscriptionId: 'sub-1', resumed: true }])

        tab1.broadcastEvent('{"type":"session-updated","sessionId":"s1"}', 'evt-42')
        expect(forwardedEvents).toEqual([
            { rawData: '{"type":"session-updated","sessionId":"s1"}', lastEventId: 'evt-42' }
        ])

        tab1.broadcastDisconnect('transport-error')
        expect(forwardedDisconnects).toEqual(['transport-error'])

        tab1.close()
        tab2.close()
    })

    it('seamlessly promotes Follower to Leader when Leader closes', async () => {
        installBrowserPrimitives()
        const roles2: GlobalSseRole[] = []

        const tab1 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: () => {},
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()
        expect(tab1.role).toBe('leader')

        const tab2 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles2.push(r),
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()
        expect(tab2.role).toBe('follower')

        // Leader closes -> Web Lock releases -> Follower automatically acquires lock.
        tab1.close()
        await flushMicrotasks()

        expect(tab2.role).toBe('leader')
        expect(roles2).toEqual(['follower', 'leader'])

        tab2.close()
    })

    it('hands off leadership when Leader becomes hidden while a Follower is visible', async () => {
        installBrowserPrimitives()
        const roles1: GlobalSseRole[] = []
        const roles2: GlobalSseRole[] = []

        const tab1 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles1.push(r),
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()

        const tab2 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles2.push(r),
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()
        expect(tab1.role).toBe('leader')
        expect(tab2.role).toBe('follower')

        // Tab 1 goes hidden while Tab 2 was registered as visible.
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        await flushMicrotasks()

        expect(tab1.role).toBe('follower')
        expect(tab2.role).toBe('leader')
        expect(roles1).toEqual(['leader', 'follower'])
        expect(roles2).toEqual(['follower', 'leader'])

        tab1.close()
        tab2.close()
    })

    it('steals leadership if Leader stops sending heartbeats past LEADER_STALE_TIMEOUT_MS', async () => {
        installBrowserPrimitives()
        const roles1: GlobalSseRole[] = []
        const roles2: GlobalSseRole[] = []

        const tab1 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles1.push(r),
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()

        const tab2 = createGlobalSseCoordinator({
            channelKey: 'https://hub.test|global',
            onRoleChange: (r) => roles2.push(r),
            onForwardedEvent: () => {},
            onForwardedConnect: () => {},
            onForwardedDisconnect: () => {}
        })
        await flushMicrotasks()
        expect(tab1.role).toBe('leader')
        expect(tab2.role).toBe('follower')

        // Simulate tab1 frozen: silence its channel postMessage so no heartbeats go out,
        // while keeping its lock held.
        const channels = [...(FakeBroadcastChannel.channels.get('global-sse-bc:https://hub.test|global') ?? [])]
        const tab1Channel = channels[0]!
        const origPost = tab1Channel.postMessage.bind(tab1Channel)
        tab1Channel.postMessage = () => {}

        vi.advanceTimersByTime(LEADER_STALE_TIMEOUT_MS + LEADER_HEARTBEAT_INTERVAL_MS)
        await flushMicrotasks()

        expect(tab2.role).toBe('leader')
        // Restore tab1 channel: tab1 received `leader-elected` from tab2 and stepped down!
        tab1Channel.postMessage = origPost
        expect(tab1.role).toBe('follower')

        tab1.close()
        tab2.close()
    })
})
