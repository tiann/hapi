/// <reference lib="webworker" />
import { precacheAndRoute } from 'workbox-precaching'
import { registerRoute } from 'workbox-routing'
import { CacheFirst, NetworkFirst } from 'workbox-strategies'
import { CacheExpiration, ExpirationPlugin } from 'workbox-expiration'
import {
    cleanupExpiredShareTransfers,
    ingestShareRequest,
    putShareTransfer,
} from './lib/shareTransfer'
import { shareTargetPathname } from './lib/sharePath'
import { cacheOkResponsesOnly, cacheJavaScriptOnly, matchesMachineCacheRoute } from './lib/swCachePolicy'
import {
    CLEANUP_OUTDATED_CACHES_MESSAGE,
    cleanupOutdatedStaticCaches,
    computeStaticCacheVersion,
    isScopedGrammarUrl,
    getSyntaxGrammarsCacheName,
} from './lib/swStaticCache'
import { focusOrOpenNotificationClient, resolveNotificationTarget } from './lib/notificationClick'

const sharePath = shareTargetPathname()

declare const self: ServiceWorkerGlobalScope & {
    __WB_MANIFEST: Array<string | { url: string; revision?: string | null }>
}

const precacheManifest = self.__WB_MANIFEST
const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'
const SW_SCOPE = self.registration?.scope
const STATIC_CACHE_VERSION = computeStaticCacheVersion(APP_VERSION, precacheManifest)
const SYNTAX_GRAMMARS_CACHE_NAME = getSyntaxGrammarsCacheName(STATIC_CACHE_VERSION, SW_SCOPE)

type PushPayload = {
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

const grammarUrls = new Set<string>()
const installationManifest = precacheManifest.filter(entry => {
    const url = new URL(typeof entry === 'string' ? entry : entry.url, SW_SCOPE).href
    if (!isScopedGrammarUrl(url, SW_SCOPE)) return true
    grammarUrls.add(url)
    return false
})
const expirationOptions = { maxEntries: 64, maxAgeSeconds: 60 * 60 * 24 * 30 }
const cleanupOptions = {
    scope: SW_SCOPE,
    async migrateGrammars(name: string, requests: readonly Request[]) {
        const source = await caches.open(name)
        const destination = await caches.open(SYNTAX_GRAMMARS_CACHE_NAME)
        const expiration = new CacheExpiration(SYNTAX_GRAMMARS_CACHE_NAME, expirationOptions)
        for (const request of requests) {
            if (!grammarUrls.has(request.url) || await destination.match(request)) continue
            const response = await source.match(request)
            if (response) {
                await destination.put(request, response)
                await expiration.updateTimestamp(request.url)
            }
        }
        await expiration.expireEntries()
    },
    clearExpiration: (name: string) => new CacheExpiration(name, expirationOptions).delete(),
}
precacheAndRoute(installationManifest)

registerRoute(
    ({ url }) => url.origin === self.location.origin && isScopedGrammarUrl(url.href, SW_SCOPE),
    new CacheFirst({
        cacheName: SYNTAX_GRAMMARS_CACHE_NAME,
        plugins: [
            cacheJavaScriptOnly,
            new ExpirationPlugin(expirationOptions),
        ],
    }),
)

registerRoute(
    ({ url }) => url.pathname === '/api/sessions',
    new NetworkFirst({
        cacheName: 'api-sessions',
        networkTimeoutSeconds: 10,
        plugins: [
            cacheOkResponsesOnly,
            new ExpirationPlugin({
                maxEntries: 10,
                maxAgeSeconds: 60 * 5
            })
        ]
    })
)

registerRoute(
    ({ url }) => /^\/api\/sessions\/[^/]+$/.test(url.pathname),
    new NetworkFirst({
        cacheName: 'api-session-detail',
        networkTimeoutSeconds: 10,
        plugins: [
            cacheOkResponsesOnly,
            new ExpirationPlugin({
                maxEntries: 20,
                maxAgeSeconds: 60 * 5
            })
        ]
    })
)

registerRoute(
    matchesMachineCacheRoute,
    new NetworkFirst({
        cacheName: 'api-machines',
        networkTimeoutSeconds: 10,
        plugins: [
            cacheOkResponsesOnly,
            new ExpirationPlugin({
                maxEntries: 5,
                maxAgeSeconds: 60 * 10
            })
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

self.addEventListener('message', (event) => {
    if (event.data?.type === 'SKIP_WAITING') {
        self.skipWaiting()
        return
    }
    if (event.data?.type === CLEANUP_OUTDATED_CACHES_MESSAGE) {
        event.waitUntil(
            cleanupOutdatedStaticCaches(self.caches, STATIC_CACHE_VERSION, cleanupOptions).catch((error) => {
                console.warn('static-cache cleanup failed', error)
            })
        )
    }
})

self.addEventListener('activate', (event) => {
    event.waitUntil(
        Promise.all([
            self.clients.claim(),
            cleanupOutdatedStaticCaches(self.caches, STATIC_CACHE_VERSION, cleanupOptions).catch((error) => {
                console.warn('static-cache cleanup failed', error)
            }),
            cleanupExpiredShareTransfers().catch((error) => {
                console.warn('share-transfer cleanup failed', error)
            }),
        ])
    )
})

self.addEventListener('push', (event) => {
    const payload = event.data?.json() as PushPayload | undefined
    if (!payload) {
        return
    }

    const title = payload.title || 'HAPI'
    const body = payload.body ?? ''
    const icon = payload.icon ?? '/pwa-192x192.png'
    const badge = payload.badge ?? '/pwa-64x64.png'
    const data = payload.data
    const tag = payload.tag

    event.waitUntil(
        self.registration.showNotification(title, {
            body,
            icon,
            badge,
            data,
            tag
        })
    )
})

self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const data = event.notification.data as { url?: string } | undefined
    const url = resolveNotificationTarget(data?.url, self.registration.scope)
    event.waitUntil(focusOrOpenNotificationClient(self.clients, url, self.registration.scope))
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
