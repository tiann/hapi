import { randomId } from './randomId'

export const LEADER_HEARTBEAT_INTERVAL_MS = 5_000
export const LEADER_STALE_TIMEOUT_MS = 15_000
export const FOLLOWER_WATCHDOG_INTERVAL_MS = 5_000

export type GlobalSseRole = 'leader' | 'follower'

export type GlobalSseBroadcastMessage =
    | {
        type: 'leader-elected'
        leaderId: string
        connected: boolean
        subscriptionId: string | null
        lastEventId: string | null
    }
    | {
        type: 'leader-heartbeat'
        leaderId: string
        connected: boolean
        subscriptionId: string | null
        lastEventId: string | null
        ts: number
    }
    | {
        type: 'leader-stepdown'
        leaderId: string
    }
    | {
        type: 'sse-event'
        leaderId: string
        rawData: string
        lastEventId?: string
    }
    | {
        type: 'sse-connect'
        leaderId: string
        subscriptionId: string | null
        resumed: boolean
    }
    | {
        type: 'sse-disconnect'
        leaderId: string
        reason: string
    }
    | {
        type: 'follower-hello'
        tabId: string
        visible: boolean
    }
    | {
        type: 'follower-visibility'
        tabId: string
        visible: boolean
    }

export interface GlobalSseLeaderHandle {
    readonly tabId: string
    readonly role: GlobalSseRole
    broadcastEvent(rawData: string, lastEventId?: string): void
    broadcastConnect(subscriptionId: string | null, resumed: boolean): void
    broadcastDisconnect(reason: string): void
    close(): void
}

export interface GlobalSseCoordinatorOptions {
    channelKey: string
    onRoleChange: (role: GlobalSseRole) => void
    onForwardedEvent: (rawData: string, lastEventId?: string) => void
    onForwardedConnect: (info: { subscriptionId: string | null; resumed: boolean }) => void
    onForwardedDisconnect: (reason: string) => void
}

function createTabId(): string {
    return randomId()
}

function isTabVisible(): boolean {
    if (typeof document === 'undefined') {
        return true
    }
    return document.visibilityState === 'visible'
}

/**
 * Returns true when both Web Locks API (`navigator.locks`) and `BroadcastChannel`
 * are available. Environments lacking either (older browsers, jsdom tests) fall
 * back to independent direct EventSource connections with zero behavior change.
 */
export function isGlobalSseSharingSupported(): boolean {
    return (
        typeof navigator !== 'undefined'
        && typeof navigator.locks?.request === 'function'
        && typeof BroadcastChannel === 'function'
    )
}

/**
 * Coordinates a single shared global SSE (`all=true`) connection across multiple
 * browser tabs of the same origin and logical hub:
 * - Tabs contend for an exclusive Web Lock (`navigator.locks.request`).
 * - The lock holder (Leader) opens the real `EventSource` and broadcasts events
 *   and connection state over `BroadcastChannel` to all Followers.
 * - Followers do not open a second global `EventSource`.
 * - When the Leader closes or crashes, Web Locks automatically grants the lock to
 *   the next waiting Follower. If the Leader is frozen (missed heartbeats past
 *   `LEADER_STALE_TIMEOUT_MS`) or becomes hidden while a Follower is visible,
 *   leadership smoothly transfers so active tabs never stall.
 */
export function createGlobalSseCoordinator(options: GlobalSseCoordinatorOptions): GlobalSseLeaderHandle {
    const tabId = createTabId()
    const lockName = `global-sse-lock:${options.channelKey}`
    const channel = new BroadcastChannel(`global-sse-bc:${options.channelKey}`)

    let closed = false
    let role: GlobalSseRole = 'follower'
    let releaseLock: (() => void) | null = null
    let waitAbortController: AbortController | null = null
    let lockEpoch = 0

    let leaderConnected = false
    let leaderSubscriptionId: string | null = null
    let lastEventId: string | null = null

    let followerNotifiedConnected = false
    let lastLeaderHeartbeatAt = Date.now()
    const visibleFollowers = new Map<string, number>()

    let heartbeatTimer: ReturnType<typeof setInterval> | null = null
    let followerWatchdogTimer: ReturnType<typeof setInterval> | null = null
    let reacquireTimer: ReturnType<typeof setTimeout> | null = null

    const safePost = (message: GlobalSseBroadcastMessage) => {
        if (closed) return
        try {
            channel.postMessage(message)
        } catch {
            // Channel may already be closed during teardown
        }
    }

    const stopHeartbeat = () => {
        if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer)
            heartbeatTimer = null
        }
    }

    const stopFollowerWatchdog = () => {
        if (followerWatchdogTimer !== null) {
            clearInterval(followerWatchdogTimer)
            followerWatchdogTimer = null
        }
    }

    const clearReacquireTimer = () => {
        if (reacquireTimer !== null) {
            clearTimeout(reacquireTimer)
            reacquireTimer = null
        }
    }

    const pruneVisibleFollowers = (now: number) => {
        for (const [id, seenAt] of visibleFollowers) {
            if (now - seenAt > LEADER_STALE_TIMEOUT_MS * 2) {
                visibleFollowers.delete(id)
            }
        }
    }

    const hasFreshVisibleFollower = (): boolean => {
        pruneVisibleFollowers(Date.now())
        return visibleFollowers.size > 0
    }

    const startFollowerWatchdog = () => {
        stopFollowerWatchdog()
        lastLeaderHeartbeatAt = Date.now()
        followerWatchdogTimer = setInterval(() => {
            if (closed || role !== 'follower') return
            if (!isTabVisible()) return
            if (Date.now() - lastLeaderHeartbeatAt >= LEADER_STALE_TIMEOUT_MS) {
                lastLeaderHeartbeatAt = Date.now()
                requestLock(true)
            }
        }, FOLLOWER_WATCHDOG_INTERVAL_MS)
    }

    const startHeartbeat = () => {
        stopHeartbeat()
        heartbeatTimer = setInterval(() => {
            if (closed || role !== 'leader') return
            pruneVisibleFollowers(Date.now())
            safePost({
                type: 'leader-heartbeat',
                leaderId: tabId,
                connected: leaderConnected,
                subscriptionId: leaderSubscriptionId,
                lastEventId,
                ts: Date.now()
            })
        }, LEADER_HEARTBEAT_INTERVAL_MS)
    }

    const becomeLeader = () => {
        if (closed) return
        stopFollowerWatchdog()
        clearReacquireTimer()
        role = 'leader'
        leaderConnected = false
        leaderSubscriptionId = null
        followerNotifiedConnected = false
        options.onRoleChange('leader')
        safePost({
            type: 'leader-elected',
            leaderId: tabId,
            connected: leaderConnected,
            subscriptionId: leaderSubscriptionId,
            lastEventId
        })
        startHeartbeat()
    }

    const stepDownToFollower = (broadcastStepdown: boolean, requeueDelayMs = 50) => {
        if (role !== 'leader') return
        stopHeartbeat()
        role = 'follower'
        leaderConnected = false
        leaderSubscriptionId = null
        followerNotifiedConnected = false
        if (broadcastStepdown) {
            safePost({ type: 'leader-stepdown', leaderId: tabId })
        }
        const release = releaseLock
        releaseLock = null
        release?.()
        options.onRoleChange('follower')
        startFollowerWatchdog()
        clearReacquireTimer()
        if (!closed) {
            reacquireTimer = setTimeout(() => {
                reacquireTimer = null
                if (!closed && role === 'follower') {
                    requestLock(false)
                }
            }, requeueDelayMs)
        }
    }

    const requestLock = (steal: boolean) => {
        if (closed) return
        lockEpoch += 1
        const myEpoch = lockEpoch
        if (waitAbortController) {
            try {
                waitAbortController.abort()
            } catch {
                // Ignore abort errors
            }
            waitAbortController = null
        }

        const lockCallback = async (lock: Lock | null) => {
            if (!lock || closed || myEpoch !== lockEpoch) {
                return
            }
            await new Promise<void>((resolve) => {
                releaseLock = () => {
                    releaseLock = null
                    resolve()
                }
                becomeLeader()
            })
        }

        if (steal) {
            // Web Locks spec disallows combining `steal: true` with `signal`.
            const lockPromise = navigator.locks.request(lockName, { steal: true }, lockCallback)
            void Promise.resolve(lockPromise).catch(() => {
                // Expected when torn down.
            })
            return
        }

        // Probe non-blockingly first: if another tab already holds the lock,
        // we immediately settle into `follower` mode and announce `follower-hello`
        // before queueing a blocking wait for seamless failover when the leader exits.
        const probePromise = navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
            if (closed || myEpoch !== lockEpoch) {
                return
            }
            if (lock) {
                await lockCallback(lock)
                return
            }
            role = 'follower'
            options.onRoleChange('follower')
            startFollowerWatchdog()
            safePost({ type: 'follower-hello', tabId, visible: isTabVisible() })
            if (closed || myEpoch !== lockEpoch) {
                return
            }
            let waitPromise: Promise<unknown>
            if (typeof AbortController !== 'undefined') {
                const controller = new AbortController()
                waitAbortController = controller
                waitPromise = navigator.locks.request(lockName, { signal: controller.signal }, lockCallback)
            } else {
                waitPromise = navigator.locks.request(lockName, lockCallback)
            }
            void Promise.resolve(waitPromise).catch(() => {
                // Expected when waitAbortController aborts during teardown or steal.
            })
        })
        void Promise.resolve(probePromise).catch(() => {
            // Expected when torn down.
        })
    }

    const handleMessage = (event: MessageEvent<unknown>) => {
        if (closed) return
        const msg = event.data as GlobalSseBroadcastMessage | null | undefined
        if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return

        if ('leaderId' in msg && msg.leaderId === tabId) return
        if ('tabId' in msg && msg.tabId === tabId) return

        switch (msg.type) {
            case 'leader-elected': {
                lastLeaderHeartbeatAt = Date.now()
                if (role === 'leader') {
                    // Another tab stole leadership (e.g. after this tab froze).
                    stepDownToFollower(false, 100)
                }
                if (role === 'follower') {
                    if (msg.lastEventId) lastEventId = msg.lastEventId
                    if (msg.connected && !followerNotifiedConnected) {
                        followerNotifiedConnected = true
                        options.onForwardedConnect({
                            subscriptionId: msg.subscriptionId,
                            resumed: true
                        })
                    }
                }
                break
            }
            case 'leader-heartbeat': {
                lastLeaderHeartbeatAt = Date.now()
                if (role === 'leader') {
                    // Split-brain guard after background thaw: yield to active leader.
                    stepDownToFollower(false, 100)
                    return
                }
                if (msg.lastEventId) lastEventId = msg.lastEventId
                if (msg.connected && !followerNotifiedConnected) {
                    followerNotifiedConnected = true
                    options.onForwardedConnect({
                        subscriptionId: msg.subscriptionId,
                        resumed: true
                    })
                }
                break
            }
            case 'leader-stepdown': {
                lastLeaderHeartbeatAt = Date.now()
                if (role === 'follower') {
                    followerNotifiedConnected = false
                }
                break
            }
            case 'sse-event': {
                lastLeaderHeartbeatAt = Date.now()
                if (role !== 'follower') return
                if (msg.lastEventId) lastEventId = msg.lastEventId
                options.onForwardedEvent(msg.rawData, msg.lastEventId)
                break
            }
            case 'sse-connect': {
                lastLeaderHeartbeatAt = Date.now()
                if (role !== 'follower') return
                followerNotifiedConnected = true
                options.onForwardedConnect({
                    subscriptionId: msg.subscriptionId,
                    resumed: msg.resumed
                })
                break
            }
            case 'sse-disconnect': {
                lastLeaderHeartbeatAt = Date.now()
                if (role !== 'follower') return
                followerNotifiedConnected = false
                options.onForwardedDisconnect(msg.reason)
                break
            }
            case 'follower-hello':
            case 'follower-visibility': {
                if (msg.visible) {
                    visibleFollowers.set(msg.tabId, Date.now())
                } else {
                    visibleFollowers.delete(msg.tabId)
                }
                if (role === 'leader') {
                    if (!isTabVisible() && msg.visible) {
                        stepDownToFollower(true, 100)
                        return
                    }
                    if (msg.type === 'follower-hello') {
                        safePost({
                            type: 'leader-heartbeat',
                            leaderId: tabId,
                            connected: leaderConnected,
                            subscriptionId: leaderSubscriptionId,
                            lastEventId,
                            ts: Date.now()
                        })
                    }
                }
                break
            }
        }
    }

    const handleVisibilityChange = () => {
        if (closed) return
        const visible = isTabVisible()
        if (role === 'leader') {
            if (!visible && hasFreshVisibleFollower()) {
                stepDownToFollower(true, 100)
            }
            return
        }
        safePost({ type: 'follower-visibility', tabId, visible })
        if (visible && Date.now() - lastLeaderHeartbeatAt >= LEADER_STALE_TIMEOUT_MS) {
            lastLeaderHeartbeatAt = Date.now()
            requestLock(true)
        }
    }

    channel.onmessage = handleMessage
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    // Contend for the Web Lock: if available we immediately become Leader;
    // otherwise we transition to Follower, announce `follower-hello`, and queue
    // a blocking wait for automatic failover when the Leader releases the lock.
    requestLock(false)

    return {
        get tabId() {
            return tabId
        },
        get role() {
            return role
        },
        broadcastEvent(rawData: string, eventLastId?: string) {
            if (closed || role !== 'leader') return
            if (eventLastId) lastEventId = eventLastId
            safePost({
                type: 'sse-event',
                leaderId: tabId,
                rawData,
                ...(eventLastId ? { lastEventId: eventLastId } : {})
            })
        },
        broadcastConnect(subscriptionId: string | null, resumed: boolean) {
            if (closed || role !== 'leader') return
            leaderConnected = true
            leaderSubscriptionId = subscriptionId
            safePost({
                type: 'sse-connect',
                leaderId: tabId,
                subscriptionId,
                resumed
            })
        },
        broadcastDisconnect(reason: string) {
            if (closed || role !== 'leader') return
            leaderConnected = false
            leaderSubscriptionId = null
            safePost({
                type: 'sse-disconnect',
                leaderId: tabId,
                reason
            })
        },
        close() {
            if (closed) return
            closed = true
            lockEpoch += 1
            stopHeartbeat()
            stopFollowerWatchdog()
            clearReacquireTimer()
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', handleVisibilityChange)
            }
            if (waitAbortController) {
                try {
                    waitAbortController.abort()
                } catch {
                    // Ignore
                }
                waitAbortController = null
            }
            if (role === 'leader') {
                try {
                    channel.postMessage({ type: 'leader-stepdown', leaderId: tabId } satisfies GlobalSseBroadcastMessage)
                } catch {
                    // Ignore
                }
            }
            const release = releaseLock
            releaseLock = null
            release?.()
            channel.onmessage = null
            try {
                channel.close()
            } catch {
                // Ignore
            }
        }
    }
}
