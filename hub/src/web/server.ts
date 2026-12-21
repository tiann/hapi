import { createOpenAILiveProxy } from './openaiLiveProxy'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { existsSync, statSync, readdirSync, readFileSync } from 'node:fs'
import { serveStatic } from 'hono/bun'
import { getConfiguration } from '../configuration'
import { APP_VERSION, FOLLOW_SESSION_REDIRECTS_HEADER, PROTOCOL_VERSION } from '@hapi/protocol'
import { buildGeminiLiveSetupMessage, isOpenAILiveModelId, QWEN_REALTIME_MODEL } from '@hapi/protocol/voice'
import { getProviderEnvironment } from '../config/providerCredentials'
import { readTitleProviderConfig } from '../sync/titleSuggestion'
import { createQwenProxyWebSocketHandler } from './qwenProxyHandler'
import { decodeVoiceSystemPromptParam } from '../voiceSystemPromptParam'
import type { SyncEngine } from '../sync/syncEngine'
import { createAuthMiddleware, type WebAppEnv } from './middleware/auth'
import { getSettingsFile, readSettingsOrThrowCached } from '../config/settings'
import { verifyWebJwt } from './authTokens'
import { createAuthRoutes } from './routes/auth'
import { createBindRoutes } from './routes/bind'
import {
    createPasskeyLoginRoutes,
    createPasskeyManagementRoutes,
    nativePasskeyConfigFromEnv,
    PasskeyChallengeStore
} from './routes/passkey'
import { createEventsRoutes } from './routes/events'
import { createFeaturesRoutes } from './routes/features'
import { createSessionsRoutes } from './routes/sessions'
import { createSessionReceiptRoutes } from './routes/sessionReceipts'
import { createMessagesRoutes } from './routes/messages'
import { createPermissionsRoutes } from './routes/permissions'
import { createMachinesRoutes } from './routes/machines'
import { createStorageRoutes } from './routes/storage'
import { createUsageRoutes } from './routes/usage'
import { createActivityRoutes } from './routes/activity'
import { createGitRoutes } from './routes/git'
import { createCliRoutes } from './routes/cli'
import { createCodexDesktopRoutes } from './routes/codexDesktop'
import { createLocalSessionRoutes } from './routes/localSessions/createLocalSessionRoutes'
import { PI_LOCAL_SESSION_SOURCE, OPENCODE_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE } from './routes/localSessions/sources'
import { createCursorLocalSessionRoutes } from './routes/cursorLocalSessions'
import { createPushRoutes } from './routes/push'
import { createDevicesRoutes } from './routes/devices'
import { createVoiceRoutes } from './routes/voice'
import { createGithubCredentialRoutes } from './routes/githubCredential'
import { createHubSettingsRoutes } from './routes/hubSettings'
import { createWorkGraphRoutes } from './routes/workGraph'
import type { SSEManager } from '../sse/sseManager'
import type { VisibilityTracker } from '../visibility/visibilityTracker'
import type { Server as BunServer, ServerWebSocket } from 'bun'
import { applyDefaultWsCompression } from './wsCompression'
import { acceptsGzip } from './sseCompression'
import type { Server as SocketEngine } from '@socket.io/bun-engine'
import { jwtVerify } from 'jose'
import type { WebSocketData } from '@socket.io/bun-engine'
import { loadEmbeddedAssetMap, type EmbeddedWebAsset } from './embeddedAssets'
import { isBunCompiled } from '../utils/bunCompiled'
import type { Store } from '../store'

// Normalise upstream close codes before forwarding to the browser client.
// Codes 1005/1006/1015 are reserved and cannot be sent in a close frame;
// abnormal upstream drops commonly produce 1006, which would throw on clientWs.close().
function toClientCloseCode(code: number): number {
    return code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 && code !== 1015
        ? code
        : 1011
}

function decodeWsText(message: string | ArrayBuffer | Uint8Array): string {
    if (typeof message === 'string') return message
    const bytes = message instanceof Uint8Array ? message : new Uint8Array(message)
    return new TextDecoder().decode(bytes)
}

function isGeminiSetupFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setup' in (parsed as object)
    } catch {
        return false
    }
}

function isGeminiSetupCompleteFrame(message: string | ArrayBuffer | Uint8Array): boolean {
    try {
        const parsed = JSON.parse(decodeWsText(message)) as unknown
        return parsed !== null && typeof parsed === 'object' && 'setupComplete' in (parsed as object)
    } catch {
        return false
    }
}

const MAX_GEMINI_PENDING_BYTES = 1024 * 1024 // 1 MiB — rejects setup-window floods
function frameByteSize(msg: string | ArrayBuffer | Uint8Array): number {
    return typeof msg === 'string' ? msg.length : (msg as ArrayBuffer | Uint8Array).byteLength
}

// Gemini Live WebSocket proxy — relays browser WS to Google, bypassing region restrictions
function createGeminiProxyWebSocketHandler() {
    const GEMINI_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'
    const upstreamMap = new WeakMap<ServerWebSocket<unknown>, WebSocket>()
    // pendingMap holds queued client frames until Google acknowledges setup via setupComplete.
    // Flushed on setupComplete; until then message() queues rather than forwards.
    const pendingMap = new WeakMap<ServerWebSocket<unknown>, Array<string | ArrayBuffer | Uint8Array>>()
    const pendingBytesMap = new WeakMap<ServerWebSocket<unknown>, number>()

    return {
        open(clientWs: ServerWebSocket<unknown>) {
            const data = clientWs.data as {
                _geminiProxy: boolean
                apiKey: string
                language?: string
                voiceName?: string
                systemInstruction?: string
                affectiveDialog?: boolean
            }
            const upstreamUrl = `${process.env.GEMINI_LIVE_WS_URL || GEMINI_WS_BASE}?key=${encodeURIComponent(data.apiKey)}`
            const pending: Array<string | ArrayBuffer | Uint8Array> = []
            pendingMap.set(clientWs, pending)
            pendingBytesMap.set(clientWs, 0)

            const upstream = new WebSocket(upstreamUrl)
            upstreamMap.set(clientWs, upstream)

            upstream.onopen = () => {
                // Hub-owned setup only — never forward client setup (prevents generic Gemini proxy abuse).
                // Do NOT flush pending here: wait for Google's setupComplete before forwarding client frames.
                upstream.send(JSON.stringify(buildGeminiLiveSetupMessage(
                    data.language,
                    data.voiceName,
                    data.systemInstruction,
                    { affectiveDialog: data.affectiveDialog }
                )))
            }
            upstream.onmessage = (event) => {
                try {
                    if (clientWs.readyState === 1) {
                        clientWs.send(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer))
                    }
                } catch { /* client gone */ }
                // Flush queued client frames only after Google acknowledges setup.
                const pending = pendingMap.get(clientWs)
                if (pending && isGeminiSetupCompleteFrame(event.data as string | ArrayBuffer)) {
                    pendingMap.delete(clientWs)
                    pendingBytesMap.delete(clientWs)
                    for (const queued of pending) {
                        try { upstream.send(queued) } catch { /* upstream gone */ }
                    }
                }
            }
            upstream.onerror = () => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(1011, 'Upstream error') } catch { /* */ }
            }
            upstream.onclose = (event) => {
                pendingMap.delete(clientWs)
                pendingBytesMap.delete(clientWs)
                try { clientWs.close(toClientCloseCode(event.code), event.reason || 'Upstream closed') } catch { /* client gone */ }
                upstreamMap.delete(clientWs)
            }
        },
        message(clientWs: ServerWebSocket<unknown>, message: string | ArrayBuffer | Uint8Array) {
            if (isGeminiSetupFrame(message)) {
                try { clientWs.close(1008, 'Client-provided Gemini setup is not allowed') } catch { /* */ }
                return
            }
            const upstream = upstreamMap.get(clientWs)
            const pending = pendingMap.get(clientWs)
            if (pending) {
                // Still awaiting setupComplete — queue, but cap to prevent setup-window floods.
                const total = (pendingBytesMap.get(clientWs) ?? 0) + frameByteSize(message)
                if (total > MAX_GEMINI_PENDING_BYTES) {
                    try { clientWs.close(1009, 'Setup-window frame budget exceeded') } catch { /* */ }
                    return
                }
                pendingBytesMap.set(clientWs, total)
                pending.push(message)
            } else if (upstream?.readyState === WebSocket.OPEN) {
                upstream.send(message)
            }
        },
        close(clientWs: ServerWebSocket<unknown>, code: number, reason: string) {
            const upstream = upstreamMap.get(clientWs)
            pendingMap.delete(clientWs)
            pendingBytesMap.delete(clientWs)
            if (upstream) {
                try { upstream.close(toClientCloseCode(code), (reason || 'Client closed').slice(0, 123)) } catch { /* */ }
                upstreamMap.delete(clientWs)
            }
        }
    }
}

// Qwen Realtime WebSocket proxy — bridges browser (no custom headers) to DashScope
// (requires Authorization header). Implementation extracted to `./qwenProxyHandler` so
// the ack-gating behaviour is unit-testable; `createQwenProxyWebSocketHandler` is imported above.

function findWebappDistDir(): { distDir: string; indexHtmlPath: string } {
    const candidates = [
        join(process.cwd(), '..', 'web', 'dist'),
        join(import.meta.dir, '..', '..', '..', 'web', 'dist'),
        join(process.cwd(), 'web', 'dist')
    ]

    for (const distDir of candidates) {
        const indexHtmlPath = join(distDir, 'index.html')
        if (existsSync(indexHtmlPath)) {
            return { distDir, indexHtmlPath }
        }
    }

    const distDir = candidates[0]
    return { distDir, indexHtmlPath: join(distDir, 'index.html') }
}

const COMPRESSIBLE_CONTENT_TYPE_REGEX =
    /^\s*(?:text\/(?!event-stream(?:[;\s]|$))[^;\s]+|application\/(?:javascript|json|xml|xml-dtd|ecmascript|dart|postscript|rtf|tar|toml|vnd\.dart|vnd\.ms-fontobject|vnd\.ms-opentype|wasm|x-httpd-php|x-javascript|x-ns-proxy-autoconfig|x-sh|x-tar|x-virtualbox-hdd|x-virtualbox-ova|x-virtualbox-ovf|x-virtualbox-vbox|x-virtualbox-vdi|x-virtualbox-vhd|x-virtualbox-vmdk|x-www-form-urlencoded)|font\/(?:otf|ttf)|image\/(?:bmp|vnd\.adobe\.photoshop|vnd\.microsoft\.icon|vnd\.ms-dds|x-icon|x-ms-bmp)|message\/rfc822|model\/gltf-binary|x-shader\/x-fragment|x-shader\/x-vertex|[^;\s]+?\+(?:json|text|xml|yaml))(?:[;\s]|$)/i

function isCompressibleContentType(contentType: string | null): boolean {
    return Boolean(contentType && COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType))
}

function withVaryAcceptEncoding(response: Response): Response {
    const existing = response.headers.get('Vary')
    if (
        existing?.trim() === '*' ||
        existing?.split(',').some((part) => part.trim().toLowerCase() === 'accept-encoding')
    ) {
        return response
    }
    const nextVary = existing ? `${existing}, Accept-Encoding` : 'Accept-Encoding'
    try {
        response.headers.set('Vary', nextVary)
        return response
    } catch {
        const headers = new Headers(response.headers)
        headers.set('Vary', nextVary)
        return new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers
        })
    }
}

export function getStaticCacheHeaders(requestPath: string, options?: { spaFallback?: boolean }): Record<string, string> {
    if (!options?.spaFallback && requestPath === '/sw.js') {
        return {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'CDN-Cache-Control': 'no-store',
            'Cloudflare-CDN-Cache-Control': 'no-store'
        }
    }
    if (!options?.spaFallback && requestPath.startsWith('/assets/fonts/')) {
        // copyKaTeXFonts (web/vite.config.ts) copies the katex fonts into
        // assets/fonts/ under their original, non-content-hashed names — the
        // only non-hashed family under /assets/ — so they must not get the
        // blanket immutable rule: a katex upgrade can revise a same-named
        // font, and immutable would pin stale bytes for up to a year in the
        // browser HTTP cache, the SW precache (vite-plugin-pwa's default
        // dontCacheBustURLsMatching ^assets/ leaves these entries without a
        // revision, so workbox installs fetch them through the HTTP cache)
        // and any CDN edge that respects origin max-age.
        return {
            'Cache-Control': 'public, max-age=86400'
        }
    }
    if (!options?.spaFallback && requestPath.startsWith('/assets/')) {
        return {
            'Cache-Control': 'public, max-age=31536000, immutable'
        }
    }
    if (
        options?.spaFallback ||
        requestPath === '/' ||
        requestPath === '/index.html' ||
        requestPath === '/404.html' ||
        requestPath === '/manifest.webmanifest'
    ) {
        return {
            'Cache-Control': 'no-cache'
        }
    }
    return {}
}

function isApiOrCliPath(path: string): boolean {
    return path === '/api' || path.startsWith('/api/') || path === '/cli' || path.startsWith('/cli/')
}

function isAssetsPath(path: string): boolean {
    return path === '/assets' || path.startsWith('/assets/')
}

function serveEmbeddedAsset(
    asset: EmbeddedWebAsset,
    method: string,
    options?: { spaFallback?: boolean }
): Response {
    const headers: Record<string, string> = {
        'Content-Type': asset.mimeType,
        ...getStaticCacheHeaders(asset.path, options)
    }

    if (method === 'HEAD') {
        return new Response(null, { status: 200, headers })
    }

    return new Response(Bun.file(asset.sourcePath), {
        headers
    })
}

function hashFileBestEffort(hash: ReturnType<typeof createHash>, filePath: string): void {
    try {
        hash.update(readFileSync(filePath))
    } catch {
        // Ignore missing/unreadable files when computing best-effort build IDs.
    }
}

function computeWebBuildId(options: {
    embeddedAssetMap: Map<string, EmbeddedWebAsset> | null
    distDir?: string
    relayMode?: boolean
}): string | null {
    if (options.relayMode) {
        return null
    }

    if (options.embeddedAssetMap) {
        const indexHtml = options.embeddedAssetMap.get('/index.html')
        if (!indexHtml) {
            return null
        }
        const hash = createHash('sha256')
        hash.update(APP_VERSION)
        for (const path of [...options.embeddedAssetMap.keys()].sort()) {
            hash.update('\0')
            hash.update(path)
        }
        hashFileBestEffort(hash, indexHtml.sourcePath)
        const swAsset = options.embeddedAssetMap.get('/sw.js')
        if (swAsset) {
            hashFileBestEffort(hash, swAsset.sourcePath)
        }
        return hash.digest('hex').slice(0, 12)
    }

    const { distDir, indexHtmlPath } = options.distDir
        ? { distDir: options.distDir, indexHtmlPath: join(options.distDir, 'index.html') }
        : findWebappDistDir()

    try {
        if (!existsSync(indexHtmlPath)) {
            return null
        }
        const indexBytes = readFileSync(indexHtmlPath)
        const hash = createHash('sha256')
        hash.update(APP_VERSION)
        hash.update(indexBytes)
        hashFileBestEffort(hash, join(distDir, 'sw.js'))
        const assetsDir = join(distDir, 'assets')
        if (existsSync(assetsDir)) {
            for (const entry of readdirSync(assetsDir).sort()) {
                hash.update('\0')
                hash.update(entry)
            }
        }
        return hash.digest('hex').slice(0, 12)
    } catch {
        return null
    }
}

export function createWebApp(options: {
    getSyncEngine: () => SyncEngine | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    jwtSecret: Uint8Array
    store: Store
    vapidPublicKey: string
    corsOrigins?: string[]
    embeddedAssetMap: Map<string, EmbeddedWebAsset> | null
    distDir?: string
    relayMode?: boolean
    officialWebUrl?: string
    hubId?: string
}): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()

    app.use('*', logger())

    const configuration = getConfiguration()
    const corsOrigins = options.corsOrigins ?? configuration.corsOrigins
    const corsOriginOption = corsOrigins.includes('*') ? '*' : corsOrigins
    const corsMiddleware = cors({
        origin: corsOriginOption,
        allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        // last-event-id: browsers attach it to EventSource reconnects for
        // SSE replay; allow it in case a browser preflights the request.
        allowHeaders: ['authorization', 'content-type', 'last-event-id', FOLLOW_SESSION_REDIRECTS_HEADER]
    })
    app.use('/health', corsMiddleware)
    app.use('/api/*', corsMiddleware)
    app.use('/cli/*', corsMiddleware)

    // Gzip JSON API and Web static asset responses (HTML, JS, CSS, SVG, TTF,
    // manifest). /cli/* stays uncompressed and /api/events uses sync-flushed
    // compression in compressSseResponse while skipping hono/compress via
    // Transfer-Encoding. Gated on acceptsGzip so `gzip;q=0` refusals are honored,
    // and adds Vary: Accept-Encoding so caches never mix representations.
    const gzipCompress = compress({ encoding: 'gzip' })
    app.use('*', async (c, next) => {
        if (c.req.path === '/cli' || c.req.path.startsWith('/cli/')) {
            return next()
        }
        if (acceptsGzip(c.req.header('Accept-Encoding'))) {
            await gzipCompress(c, next)
        } else {
            await next()
        }

        const contentEncoding = c.res.headers.get('Content-Encoding')
        const shouldVary = contentEncoding === 'gzip' || (
            !contentEncoding &&
            !c.res.headers.has('Transfer-Encoding') &&
            isCompressibleContentType(c.res.headers.get('Content-Type'))
        )
        if (shouldVary) {
            c.res = withVaryAcceptEncoding(c.res)
        }
    })

    const buildDir = options.distDir ?? findWebappDistDir().distDir
    let buildMarker: string | undefined
    let webBuildId: string | null = null
    function refreshDiskBuildId() {
        if (options.embeddedAssetMap || options.relayMode) return
        try {
            const marker = ['index.html', 'sw.js', 'assets'].map(name => {
                const stat = statSync(join(buildDir, name), { throwIfNoEntry: false, bigint: true })
                return stat ? `${stat.ino}:${stat.ctimeNs}:${stat.size}` : ''
            }).join('|')
            if (marker !== buildMarker) {
                webBuildId = computeWebBuildId(options)
                buildMarker = webBuildId ? marker : undefined
            }
        } catch {
            webBuildId = null
            buildMarker = undefined
        }
    }
    if (options.embeddedAssetMap || options.relayMode) {
        webBuildId = computeWebBuildId(options)
    } else {
        refreshDiskBuildId()
    }

    // Health check endpoint (no auth required).
    // Capabilities are additive so older clients can ignore unknown fields.
    app.get('/health', (c) => {
        refreshDiskBuildId()
        c.header('Cache-Control', 'no-store')
        return c.json({
            status: 'ok',
            version: APP_VERSION,
            ...(webBuildId ? { webBuildId } : {}),
            protocolVersion: PROTOCOL_VERSION,
            ...(options.hubId ? { hubId: options.hubId } : {}),
            capabilities: {
                workGraph: true,
                titleSuggestion: readTitleProviderConfig() !== null
            }
        })
    })

    app.route('/cli', createCliRoutes(options.getSyncEngine))

    app.route('/api', createAuthRoutes(options.jwtSecret, options.store))
    app.route('/api', createBindRoutes(options.jwtSecret, options.store))
    const passkeyDeps = {
        jwtSecret: options.jwtSecret,
        store: options.store,
        corsOrigins: () => corsOrigins,
        hubUrl: () => configuration.publicUrl,
        challenges: new PasskeyChallengeStore(),
        native: nativePasskeyConfigFromEnv()
    }
    app.route('/api', createPasskeyLoginRoutes(passkeyDeps))

    app.use('/api/*', createAuthMiddleware(options.jwtSecret))
    app.route('/api', createFeaturesRoutes())
    app.route('/api', createPasskeyManagementRoutes(passkeyDeps))
    app.route('/api', createEventsRoutes(options.getSseManager, options.getSyncEngine, options.getVisibilityTracker))
    app.route('/api', createSessionsRoutes(options.getSyncEngine))
    app.route('/api', createSessionReceiptRoutes(options.getSyncEngine))
    app.route('/api', createMessagesRoutes(options.getSyncEngine))
    app.route('/api', createPermissionsRoutes(options.getSyncEngine))
    app.route('/api', createMachinesRoutes(options.getSyncEngine, { dataDir: configuration.dataDir }))
    app.route('/api', createStorageRoutes(configuration.dbPath))
    app.route('/api', createHubSettingsRoutes(configuration.dataDir, options.getSyncEngine))
    app.route('/api', createUsageRoutes(options.store, options.getSyncEngine))
    app.route('/api', createActivityRoutes(options.store))
    app.route('/api', createGitRoutes(options.getSyncEngine))
    // 中文注释：这里提供两类 Codex 辅助能力：扫描本地 transcript 以导入到 Hapi，以及按需重启 Codex Desktop 客户端。
    app.route('/api', createCodexDesktopRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    // Local-session import registry: one generic route pair per mounted source
    // (Pi, OpenCode, Claude); the generic importer owns target matching,
    // atomic persistence and launch config. Codex stays on its desktop route
    // to keep the sidecar capabilities and the Codex wire schema separate.
    app.route('/api', createLocalSessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine,
        sources: [PI_LOCAL_SESSION_SOURCE, OPENCODE_LOCAL_SESSION_SOURCE, CLAUDE_LOCAL_SESSION_SOURCE]
    }))
    // Cursor: same REST pair as the registry flavors, but import runs ACP
    // prepare/verify then attaches an empty-message HAPI row (resume owns scrollback).
    app.route('/api', createCursorLocalSessionRoutes({
        store: options.store,
        getSyncEngine: options.getSyncEngine
    }))
    app.route('/api', createPushRoutes(options.store, options.vapidPublicKey))
    app.route('/api', createDevicesRoutes(options.store, options.hubId))
    app.route('/api', createVoiceRoutes({ dataDir: configuration.dataDir }))
    app.route('/api', createGithubCredentialRoutes({ dataDir: configuration.dataDir }))
    // Path is intentionally NOT `/api/events` — that route is the SSE stream.
    app.route('/api', createWorkGraphRoutes(options.store))

    // Skip static serving in relay mode, show helpful message on root
    if (options.relayMode) {
        const officialUrl = options.officialWebUrl || 'https://app.hapi.run'
        app.get('/', (c) => {
            return c.html(`<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>HAPI Hub</title></head>
<body style="font-family: system-ui; padding: 2rem; max-width: 600px;">
<h1>HAPI Hub</h1>
<p>This hub is running in relay mode. Please use the official web app:</p>
<p><a href="${officialUrl}">${officialUrl}</a></p>
<details>
<summary>Why am I seeing this?</summary>
<p style="margin-top: 0.5rem; color: #666;">
When relay mode is enabled, all traffic flows through our relay infrastructure with end-to-end encryption.
To reduce bandwidth and improve performance, the frontend is served separately
from GitHub Pages instead of through the relay tunnel.
</p>
</details>
</body>
</html>`)
        })
        return app
    }

    if (options.embeddedAssetMap) {
        const embeddedAssetMap = options.embeddedAssetMap
        const indexHtmlAsset = embeddedAssetMap.get('/index.html')

        if (!indexHtmlAsset) {
            app.get('*', (c) => {
                return c.text(
                    'Embedded Mini App is missing index.html. Rebuild the executable after running bun run build:web.',
                    503
                )
            })
            return app
        }

        app.use('*', async (c, next) => {
            if (isApiOrCliPath(c.req.path)) {
                return await next()
            }

            if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
                return await next()
            }

            const lookupPath = c.req.path === '/' ? '/index.html' : c.req.path
            const asset = embeddedAssetMap.get(lookupPath)
            if (asset) {
                return serveEmbeddedAsset(asset, c.req.method)
            }

            if (isAssetsPath(c.req.path)) {
                c.header('Cache-Control', 'no-store')
                return c.notFound()
            }

            return await next()
        })

        app.get('*', async (c, next) => {
            if (isApiOrCliPath(c.req.path)) {
                await next()
                return
            }

            if (isAssetsPath(c.req.path)) {
                c.header('Cache-Control', 'no-store')
                return c.notFound()
            }

            return serveEmbeddedAsset(indexHtmlAsset, c.req.method, { spaFallback: true })
        })

        return app
    }

    const { distDir, indexHtmlPath } = options.distDir
        ? { distDir: options.distDir, indexHtmlPath: join(options.distDir, 'index.html') }
        : findWebappDistDir()

    if (!existsSync(indexHtmlPath)) {
        app.get('/', (c) => {
            return c.text(
                'Mini App is not built.\n\nRun:\n  cd web\n  bun install\n  bun run build\n',
                503
            )
        })
        return app
    }

    const serveDistStatic = serveStatic({
        root: distDir,
        onFound: (_filePath, ctx) => {
            for (const [key, value] of Object.entries(getStaticCacheHeaders(ctx.req.path))) {
                ctx.header(key, value)
            }
        }
    })
    const serveDistSpaFallback = serveStatic({
        root: distDir,
        path: 'index.html',
        onFound: (_filePath, ctx) => {
            for (const [key, value] of Object.entries(getStaticCacheHeaders('/index.html', { spaFallback: true }))) {
                ctx.header(key, value)
            }
        }
    })

    app.use('*', async (c, next) => {
        if (isApiOrCliPath(c.req.path)) {
            await next()
            return
        }

        if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
            await next()
            return
        }

        const response = await serveDistStatic(c, next)
        if (!response && !c.finalized && isAssetsPath(c.req.path)) {
            c.header('Cache-Control', 'no-store')
            return c.notFound()
        }
        return response
    })

    app.get('*', async (c, next) => {
        if (isApiOrCliPath(c.req.path)) {
            await next()
            return
        }

        if (isAssetsPath(c.req.path)) {
            c.header('Cache-Control', 'no-store')
            return c.notFound()
        }

        return await serveDistSpaFallback(c, next)
    })

    return app
}

export async function startWebServer(options: {
    getSyncEngine: () => SyncEngine | null
    getSseManager: () => SSEManager | null
    getVisibilityTracker: () => VisibilityTracker | null
    jwtSecret: Uint8Array
    store: Store
    vapidPublicKey: string
    socketEngine: SocketEngine
    corsOrigins?: string[]
    relayMode?: boolean
    officialWebUrl?: string
    hubId?: string
}): Promise<BunServer<WebSocketData>> {
    const isCompiled = isBunCompiled()
    const embeddedAssetMap = isCompiled ? await loadEmbeddedAssetMap() : null
    const app = createWebApp({
        getSyncEngine: options.getSyncEngine,
        getSseManager: options.getSseManager,
        getVisibilityTracker: options.getVisibilityTracker,
        jwtSecret: options.jwtSecret,
        store: options.store,
        vapidPublicKey: options.vapidPublicKey,
        corsOrigins: options.corsOrigins,
        embeddedAssetMap,
        relayMode: options.relayMode,
        officialWebUrl: options.officialWebUrl,
        hubId: options.hubId
    })

    const configuration = getConfiguration()
    const socketHandler = options.socketEngine.handler()

    // Wrap socket.io websocket handler to also support Gemini/Qwen proxy connections
    const originalWsHandler = socketHandler.websocket
    const geminiProxyHandler = createGeminiProxyWebSocketHandler()
    const openaiLive = createOpenAILiveProxy()
    const qwenProxyHandler = createQwenProxyWebSocketHandler()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const server = (Bun.serve as any)({
        hostname: configuration.listenHost,
        port: configuration.listenPort,
        idleTimeout: Math.max(30, socketHandler.idleTimeout),
        maxRequestBodySize: Math.max(socketHandler.maxRequestBodySize, 68 * 1024 * 1024),
        websocket: {
            ...originalWsHandler,
            // Advertise permessage-deflate. Negotiation alone compresses
            // nothing in Bun — each send() opts in — so open() below also
            // makes compression the default for flagless sends. See
            // wsCompression.ts for the contract.
            perMessageDeflate: true,
            open(ws: unknown) {
                applyDefaultWsCompression(ws as ServerWebSocket<unknown>)
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; _openaiLive?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.open(wsAny)
                } else if (wsAny.data?._openaiLive) {
                    openaiLive.open(wsAny)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.open(wsAny)
                } else {
                    originalWsHandler.open?.(ws as never)
                }
            },
            message(ws: unknown, message: unknown) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; _openaiLive?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.message(wsAny, message as string)
                } else if (wsAny.data?._openaiLive) {
                    openaiLive.message(wsAny, message as string | Buffer)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.message(wsAny, message as string)
                } else {
                    originalWsHandler.message?.(ws as never, message as never)
                }
            },
            close(ws: unknown, code: number, reason: string) {
                const wsAny = ws as ServerWebSocket<{ _qwenProxy?: boolean; _geminiProxy?: boolean; _openaiLive?: boolean }>
                if (wsAny.data?._geminiProxy) {
                    geminiProxyHandler.close(wsAny, code, reason)
                } else if (wsAny.data?._openaiLive) {
                    openaiLive.close(wsAny)
                } else if (wsAny.data?._qwenProxy) {
                    qwenProxyHandler.close(wsAny, code, reason)
                } else {
                    originalWsHandler.close?.(ws as never, code as never, reason as never)
                }
            }
        },
        fetch: async (req: Request, server: BunServer<WebSocketData>) => {
            const url = new URL(req.url)
            if (url.pathname.startsWith('/socket.io/')) {
                return socketHandler.fetch(req, server as never)
            }

            // Voice WebSocket proxies — require JWT auth via query param
            // (browser WebSocket API cannot set custom headers)
            let openAILiveNamespace: string | undefined
            if (url.pathname === '/api/voice/gemini-ws' || url.pathname === '/api/voice/qwen-ws' || url.pathname === '/api/voice/openai-live-ws') {
                const token = url.searchParams.get('token')
                if (!token) {
                    return new Response('Missing authorization token', { status: 401 })
                }
                try {
                    if (url.pathname === '/api/voice/openai-live-ws') {
                        const claims = await verifyWebJwt(options.jwtSecret, token)
                        if (!claims) return new Response('Invalid token payload', { status: 401 })
                        openAILiveNamespace = claims.ns
                    } else {
                        await jwtVerify(token, options.jwtSecret, { algorithms: ['HS256'] })
                    }
                } catch {
                    return new Response('Invalid token', { status: 401 })
                }
            }

            if (url.pathname === '/api/voice/openai-live-ws') {
                const apiKey = getProviderEnvironment().OPENAI_API_KEY?.trim()
                if (!apiKey) return new Response('OpenAI API key not configured', { status: 400 })
                const settings = await readSettingsOrThrowCached(getSettingsFile(configuration.dataDir))
                const storedModel = openAILiveNamespace === undefined ? undefined : settings.openAILiveModels?.[openAILiveNamespace]
                const model = isOpenAILiveModelId(storedModel) ? storedModel : url.searchParams.get('model')
                if (model !== null && !isOpenAILiveModelId(model)) {
                    return new Response('Invalid GPT-Live model ID', { status: 400 })
                }
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: {
                        _openaiLive: true,
                        apiKey,
                        model: model ?? undefined,
                        voice: url.searchParams.get('voice'),
                        language: url.searchParams.get('language') ?? undefined
                    }
                })
                if (!upgraded) return new Response('WebSocket upgrade failed', { status: 500 })
                return undefined as unknown as Response
            }

            // Gemini Live WebSocket proxy
            if (url.pathname === '/api/voice/gemini-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY
                if (!apiKey) {
                    return new Response('Gemini API key not configured', { status: 400 })
                }
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                const affectiveDialog = url.searchParams.get('affectiveDialog') === '1'
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _geminiProxy: true, apiKey, language, voiceName: voiceParam, systemInstruction, affectiveDialog }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }
            // Qwen Realtime WebSocket proxy
            if (url.pathname === '/api/voice/qwen-ws') {
                const env = getProviderEnvironment()
                const apiKey = env.DASHSCOPE_API_KEY || env.QWEN_API_KEY
                const model = QWEN_REALTIME_MODEL
                const language = url.searchParams.get('language') ?? undefined
                const voiceParam = url.searchParams.get('voice')?.trim() || undefined
                const systemInstruction = decodeVoiceSystemPromptParam(url.searchParams.get('systemPrompt'))
                if (!apiKey) {
                    return new Response('DashScope API key not configured', { status: 400 })
                }
                const upgraded = (server as unknown as { upgrade: (req: Request, opts: unknown) => boolean }).upgrade(req, {
                    data: { _qwenProxy: true, apiKey, model, language, voiceName: voiceParam, systemInstruction }
                })
                if (!upgraded) {
                    return new Response('WebSocket upgrade failed', { status: 500 })
                }
                return undefined as unknown as Response
            }

            return app.fetch(req, { disableRequestIdleTimeout: (request) => server.timeout(request, 0) })
        }
    })

    console.log(`[Web] hub listening on ${configuration.listenHost}:${configuration.listenPort}`)
    console.log(`[Web] public URL: ${configuration.publicUrl}`)

    return server
}
