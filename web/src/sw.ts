/// <reference lib="webworker" />
import { precacheAndRoute } from 'workbox-precaching'
import { registerRoute } from 'workbox-routing'
import { CacheFirst, NetworkFirst } from 'workbox-strategies'
import { ExpirationPlugin } from 'workbox-expiration'
import {
    cleanupExpiredShareTransfers,
    ingestShareRequest,
    putShareTransfer,
} from './lib/shareTransfer'
import { shareTargetPathname } from './lib/sharePath'
import { PUSH_AUDIENCE_MESSAGE_TYPE, type PushAudience } from './lib/pushAudience'
import { getStoredPushAudience, setStoredPushAudience } from './lib/pushAudienceStore'
import {
    API_CACHE_SCOPE_PARAM,
    AUTHENTICATED_API_CACHE_NAMES,
    CLEAR_API_CACHES_MESSAGE_TYPE,
    LEGACY_CACHE_BYPASS_PARAM,
    PARTITIONED_API_CACHE_CAPABILITY,
    authenticatedApiCachePolicy,
    cacheJavaScriptOnly,
    hashApiCacheScope,
} from './lib/swCachePolicy'
import { focusOrOpenNotificationClient, resolveNotificationTarget } from './lib/notificationClick'

const sharePath = shareTargetPathname()

declare const self: ServiceWorkerGlobalScope & {
    __WB_MANIFEST: Array<string | { url: string; revision?: string }>
}

type PushNotificationContent = {
    title: string
    body?: string
    icon?: string
    badge?: string
    tag?: string
    data?: {
        type?: string
        sessionId?: string
        url?: string
    }
}

type PushPayload = PushNotificationContent & {
    /** Identity the registration was enrolled for; gates content when it does not match the app's audience. */
    audience?: PushAudience
    /** Detailed notification fields revealed only after `audience` matches (hidden from pre-upgrade workers). */
    details?: PushNotificationContent
}

// Bypass Workbox precache when explicitly re-authenticating through Cloudflare Access
// so the top-level navigation hits the Access edge instead of a cached shell.
self.addEventListener('fetch', (event) => {
    const request = event.request
    if (request.mode !== 'navigate') return
    const url = new URL(request.url)
    if (!url.searchParams.has('cf_reauth')) return
    event.respondWith(fetch(request))
})

precacheAndRoute(self.__WB_MANIFEST)

registerRoute(
    ({ url }) => url.origin === self.location.origin && /\/assets\/shiki-[^/]+\.js$/.test(url.pathname),
    new CacheFirst({
        cacheName: 'syntax-grammars',
        plugins: [
            cacheJavaScriptOnly,
            new ExpirationPlugin({ maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 30 }),
        ],
    }),
)

const sessionsExpirationPlugin = new ExpirationPlugin({
    maxEntries: 10,
    maxAgeSeconds: 60 * 5
})

const sessionDetailExpirationPlugin = new ExpirationPlugin({
    maxEntries: 20,
    maxAgeSeconds: 60 * 5
})

const machinesExpirationPlugin = new ExpirationPlugin({
    maxEntries: 5,
    maxAgeSeconds: 60 * 10
})

const authenticatedApiCaches = [
    { name: 'api-sessions', plugin: sessionsExpirationPlugin },
    { name: 'api-session-detail', plugin: sessionDetailExpirationPlugin },
    { name: 'api-machines', plugin: machinesExpirationPlugin },
] as const

async function clearApiCachesFromServiceWorker(preserveIdentity?: string | null): Promise<void> {
    if (!preserveIdentity || typeof self.caches === 'undefined') {
        await Promise.all(authenticatedApiCaches.map(({ plugin }) => plugin.deleteCacheAndMetadata().catch(() => {})))
        if (typeof self.caches !== 'undefined') {
            await Promise.all(AUTHENTICATED_API_CACHE_NAMES.map((cacheName) => self.caches.delete(cacheName).catch(() => false)))
        }
        return
    }

    const scopeByOrigin = new Map<string, string | null>()
    await Promise.all(authenticatedApiCaches.map(async ({ name, plugin }) => {
        if (!(await self.caches.has(name).catch(() => false))) {
            await plugin.deleteCacheAndMetadata().catch(() => {})
            return
        }
        const cache = await self.caches.open(name)
        const keys = await cache.keys()
        let kept = 0
        const toDelete: Request[] = []
        for (const request of keys) {
            try {
                const url = new URL(request.url)
                let preserveScope = scopeByOrigin.get(url.origin)
                if (preserveScope === undefined) {
                    preserveScope = await hashApiCacheScope(url.origin, preserveIdentity)
                    scopeByOrigin.set(url.origin, preserveScope)
                }
                if (preserveScope && url.searchParams.get(API_CACHE_SCOPE_PARAM) === preserveScope) {
                    kept += 1
                    continue
                }
            } catch {
                // Delete malformed cache entries.
            }
            toDelete.push(request)
        }
        if (kept === 0) {
            await plugin.deleteCacheAndMetadata().catch(() => {})
            await self.caches.delete(name).catch(() => false)
        } else if (toDelete.length > 0) {
            await Promise.all(toDelete.map((request) => cache.delete(request).catch(() => false)))
        }
    }))
}

registerRoute(
    ({ url }) => url.pathname === '/api/sessions' && !url.searchParams.has(LEGACY_CACHE_BYPASS_PARAM),
    new NetworkFirst({
        cacheName: 'api-sessions',
        networkTimeoutSeconds: 10,
        plugins: [
            authenticatedApiCachePolicy,
            sessionsExpirationPlugin,
        ]
    })
)

registerRoute(
    ({ url }) => /^\/api\/sessions\/[^/]+$/.test(url.pathname) && !url.searchParams.has(LEGACY_CACHE_BYPASS_PARAM),
    new NetworkFirst({
        cacheName: 'api-session-detail',
        networkTimeoutSeconds: 10,
        plugins: [
            authenticatedApiCachePolicy,
            sessionDetailExpirationPlugin,
        ]
    })
)

registerRoute(
    ({ url }) => url.pathname === '/api/machines' && !url.searchParams.has(LEGACY_CACHE_BYPASS_PARAM),
    new NetworkFirst({
        cacheName: 'api-machines',
        networkTimeoutSeconds: 10,
        plugins: [
            authenticatedApiCachePolicy,
            machinesExpirationPlugin,
        ]
    })
)

registerRoute(
    /^https:\/\/cdn\.socket\.io\/.*/,
    new CacheFirst({
        cacheName: 'cdn-socketio',
        plugins: [
            new ExpirationPlugin({
                maxEntries: 5,
                maxAgeSeconds: 60 * 60 * 24 * 30
            })
        ]
    })
)

registerRoute(
    /^https:\/\/telegram\.org\/.*/,
    new CacheFirst({
        cacheName: 'cdn-telegram',
        plugins: [
            new ExpirationPlugin({
                maxEntries: 5,
                maxAgeSeconds: 60 * 60 * 24 * 7
            })
        ]
    })
)

function normalizePushAudience(value: unknown): PushAudience | null {
    if (!value || typeof value !== 'object') return null
    const candidate = value as { ns?: unknown; sub?: unknown }
    if (typeof candidate.ns !== 'string' || typeof candidate.sub !== 'string') return null
    return { ns: candidate.ns, sub: candidate.sub }
}

let pushAudienceQueue: Promise<void> = Promise.resolve()

function enqueuePushAudienceOp(task: () => Promise<void>): Promise<void> {
    const run = pushAudienceQueue.then(task, task)
    pushAudienceQueue = run.then(() => undefined, () => undefined)
    return run
}

async function dismissMismatchedAccessNotifications(currentAudience: PushAudience | null): Promise<void> {
    if (typeof self.registration.getNotifications !== 'function') return
    const notifications = await self.registration.getNotifications().catch(() => [])
    for (const notification of notifications) {
        const notifAudience = normalizePushAudience(
            (notification.data as { __hapiAudience?: unknown } | undefined)?.__hapiAudience
        )
        if (!notifAudience) continue
        if (!currentAudience || currentAudience.ns !== notifAudience.ns || currentAudience.sub !== notifAudience.sub) {
            notification.close()
        }
    }
}

self.addEventListener('message', (event) => {
    if (event.data?.type === 'SKIP_WAITING') {
        self.skipWaiting()
    } else if (event.data?.type === PARTITIONED_API_CACHE_CAPABILITY) {
        event.ports[0]?.postMessage(PARTITIONED_API_CACHE_CAPABILITY)
    } else if (event.data?.type === CLEAR_API_CACHES_MESSAGE_TYPE) {
        const preserveIdentity = typeof event.data.preserveIdentity === 'string'
            ? event.data.preserveIdentity
            : null
        event.waitUntil?.(clearApiCachesFromServiceWorker(preserveIdentity))
    } else if (event.data?.type === PUSH_AUDIENCE_MESSAGE_TYPE) {
        // Persist the app's current identity so tagged pushes can be compared
        // against it even after this worker is replaced, and dismiss already
        // visible detailed Access notifications that no longer match.
        const audience = normalizePushAudience(event.data.audience)
        const revision = typeof event.data.revision === 'number' && Number.isFinite(event.data.revision)
            ? event.data.revision
            : undefined
        event.waitUntil?.(enqueuePushAudienceOp(async () => {
            try {
                await setStoredPushAudience(audience, revision)
                const current = await getStoredPushAudience()
                await dismissMismatchedAccessNotifications(current)
            } catch {
                // Storage read/write failed: skip dismissal so an IndexedDB
                // error cannot close the active account's notifications.
            }
        }))
    }
})

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim())
})

self.addEventListener('push', (event) => {
    const payload = event.data?.json() as PushPayload | undefined
    if (!payload) {
        return
    }

    const displayPush = async () => {
        // A tagged payload belongs to the Access identity its registration was
        // enrolled for. When the app now holds a different identity — or none
        // yet — the payload's session name belongs to another account, so the
        // browser still gets a visible notification (required to surface any
        // activity) but with content that names nothing. Untagged payloads
        // come from registrations that were never bound to Access and keep
        // their original content.
        if (payload.audience) {
            const stored = await getStoredPushAudience().catch(() => null)
            if (!stored || stored.ns !== payload.audience.ns || stored.sub !== payload.audience.sub) {
                // The generic notification carries a fixed tag so repeated
                // mismatched pushes collapse into one instead of stacking. It
                // never reuses the payload's tag and carries no data.
                await self.registration.showNotification('HAPI', {
                    body: 'New activity in another account',
                    icon: '/pwa-192x192.png',
                    badge: '/pwa-64x64.png',
                    tag: 'push-audience-mismatch'
                })
                return
            }
        }

        const content = payload.audience && payload.details ? payload.details : payload
        const title = content.title || 'HAPI'
        const body = content.body ?? ''
        const icon = content.icon ?? '/pwa-192x192.png'
        const badge = content.badge ?? '/pwa-64x64.png'
        const data = payload.audience
            ? { ...(content.data ?? {}), __hapiAudience: payload.audience }
            : content.data
        const tag = content.tag

        await self.registration.showNotification(title, {
            body,
            icon,
            badge,
            data,
            tag
        })
    }

    event.waitUntil(payload.audience ? enqueuePushAudienceOp(displayPush) : displayPush())
})

self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const data = event.notification.data as { url?: string; __hapiAudience?: unknown } | undefined
    const url = resolveNotificationTarget(data?.url, self.registration.scope)
    const audience = normalizePushAudience(data?.__hapiAudience)
    event.waitUntil(focusOrOpenNotificationClient(self.clients, url, self.registration.scope, audience))
})

// Web Share Target — manifest declares POST /share, Android Chrome posts a
// multipart form with title/text/url/files. Stash in IDB so the SPA route
// can read it after the 303 redirect (which converts POST -> GET).
self.addEventListener('fetch', (event) => {
    const request = event.request
    if (request.method !== 'POST') return
    const url = new URL(request.url)
    if (url.pathname !== sharePath) return

    event.respondWith(handleShareTarget(request))
})

async function handleShareTarget(request: Request): Promise<Response> {
    // Resolve to absolute URLs because Response.redirect throws on relative
    // input per the Fetch spec; Chrome currently tolerates relative paths
    // but the SW spec is explicit and the cost of resolving is one line.
    const origin = self.location.origin
    try {
        const { redirectTo } = await ingestShareRequest(request, { put: putShareTransfer })
        return Response.redirect(new URL(redirectTo, origin).toString(), 303)
    } catch (error) {
        // Surface a minimal page if IDB write fails — don't 5xx silently or
        // the user gets a Chrome error sheet instead of useful UI.
        console.error('share-target ingest failed', error)
        return Response.redirect(new URL(`${sharePath}?error=ingest`, origin).toString(), 303)
    }
}

// Best-effort GC for stale share transfers (TTL-only — never blocks
// anything else). 1h TTL is set in shareTransfer.ts.
self.addEventListener('activate', (event) => {
    event.waitUntil(
        cleanupExpiredShareTransfers().catch((error) => {
            console.warn('share-transfer cleanup failed', error)
        })
    )
})
