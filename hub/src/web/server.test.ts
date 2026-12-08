import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'
import { createConfiguration } from '../configuration'
import { Store } from '../store'
import type { EmbeddedWebAsset } from './embeddedAssets'
import { createWebApp } from './server'
import { StaticCompressionCache, negotiateStaticEncodings } from './staticCompression'

const JWT_SECRET = new Uint8Array(randomBytes(32))

const HTML_BODY = `<!doctype html><html><head><title>HAPI</title></head><body><div id="root">${'<span>hapi-shell</span>'.repeat(160)}</div></body></html>`
const JS_BODY = `// main bundle\nexport const payload = ${JSON.stringify('abcdef0123456789'.repeat(200))};\nconsole.log(payload.length);\n`
const CSS_BODY = `/* styles */\n${'.app-shell { color: #111; background: #fff; padding: 12px; }\n'.repeat(80)}`
const SW_BODY = `// service worker\nself.addEventListener('fetch', () => {});\n${'// cache-entry\n'.repeat(180)}`
const MANIFEST_BODY = JSON.stringify({
    name: 'HAPI',
    short_name: 'HAPI',
    description: 'remote agent interface '.repeat(120),
    display: 'standalone'
})
const PNG_BYTES = new Uint8Array(3000).fill(0x89)
const WOFF2_BYTES = new Uint8Array(3000).fill(0x77)

const stores: Store[] = []
function newStore(): Store {
    const store = new Store(':memory:')
    stores.push(store)
    return store
}

let homeDir = ''
let previousHapiHome: string | undefined
let distDir = ''
let embeddedAssetMap = new Map<string, EmbeddedWebAsset>()

function writeFixture(relPath: string, content: string | Uint8Array): string {
    const fullPath = join(distDir, relPath.replace(/^\//, ''))
    mkdirSync(join(fullPath, '..'), { recursive: true })
    writeFileSync(fullPath, content)
    return fullPath
}

beforeAll(async () => {
    previousHapiHome = process.env.HAPI_HOME
    homeDir = mkdtempSync(join(tmpdir(), 'hapi-web-server-home-'))
    process.env.HAPI_HOME = homeDir
    await createConfiguration()

    distDir = mkdtempSync(join(tmpdir(), 'hapi-web-server-dist-'))
    const indexPath = writeFixture('/index.html', HTML_BODY)
    const jsPath = writeFixture('/assets/index-test.js', JS_BODY)
    const cssPath = writeFixture('/assets/index-test.css', CSS_BODY)
    const swPath = writeFixture('/sw.js', SW_BODY)
    const manifestPath = writeFixture('/manifest.webmanifest', MANIFEST_BODY)
    const pngPath = writeFixture('/pwa-192x192.png', PNG_BYTES)
    const woff2Path = writeFixture('/assets/fonts/test.woff2', WOFF2_BYTES)

    embeddedAssetMap = new Map<string, EmbeddedWebAsset>([
        ['/index.html', { path: '/index.html', sourcePath: indexPath, mimeType: 'text/html; charset=utf-8' }],
        ['/assets/index-test.js', { path: '/assets/index-test.js', sourcePath: jsPath, mimeType: 'text/javascript; charset=utf-8' }],
        ['/assets/index-test.css', { path: '/assets/index-test.css', sourcePath: cssPath, mimeType: 'text/css; charset=utf-8' }],
        ['/sw.js', { path: '/sw.js', sourcePath: swPath, mimeType: 'text/javascript; charset=utf-8' }],
        ['/manifest.webmanifest', { path: '/manifest.webmanifest', sourcePath: manifestPath, mimeType: 'application/manifest+json; charset=utf-8' }],
        ['/pwa-192x192.png', { path: '/pwa-192x192.png', sourcePath: pngPath, mimeType: 'image/png' }],
        ['/assets/fonts/test.woff2', { path: '/assets/fonts/test.woff2', sourcePath: woff2Path, mimeType: 'font/woff2' }]
    ])
})

afterEach(() => {
    for (const store of stores.splice(0)) {
        store.close()
    }
})

afterAll(() => {
    if (previousHapiHome === undefined) {
        delete process.env.HAPI_HOME
    } else {
        process.env.HAPI_HOME = previousHapiHome
    }
    // homeDir is deliberately left in place. createConfiguration() is a
    // process-wide singleton and bun runs every test file in one process, so
    // test files that run after this one still write settings under homeDir;
    // removing it made routes/cli.test.ts fail with ENOENT whenever it ran later.
    if (distDir) {
        rmSync(distDir, { recursive: true, force: true })
    }
})

function buildApp(mode: 'embeddedAssetMap' | 'distDir') {
    return createWebApp({
        getSyncEngine: () => null,
        getSseManager: () => null,
        getVisibilityTracker: () => null,
        jwtSecret: JWT_SECRET,
        store: newStore(),
        vapidPublicKey: 'test-vapid-public-key',
        embeddedAssetMap: mode === 'embeddedAssetMap' ? embeddedAssetMap : null,
        distDir: mode === 'distDir' ? distDir : undefined
    })
}

describe.each(['embeddedAssetMap', 'distDir'] as const)('web static asset serving (%s)', (mode) => {
    it('gzips HTML, JS, CSS, manifest, sw.js, and SPA fallback when client accepts gzip only', async () => {
        const app = buildApp(mode)
        const cases: Array<{ path: string; expected: string }> = [
            { path: '/', expected: HTML_BODY },
            { path: '/assets/index-test.js', expected: JS_BODY },
            { path: '/assets/index-test.css', expected: CSS_BODY },
            { path: '/sw.js', expected: SW_BODY },
            { path: '/manifest.webmanifest', expected: MANIFEST_BODY },
            { path: '/sessions/abc', expected: HTML_BODY }
        ]

        for (const testCase of cases) {
            const res = await app.request(testCase.path, {
                headers: { 'Accept-Encoding': 'gzip' }
            })
            expect(res.status).toBe(200)
            expect(res.headers.get('Content-Encoding')).toBe('gzip')
            expect((res.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')

            const compressed = Buffer.from(await res.arrayBuffer())
            expect(compressed.byteLength).toBeLessThan(Buffer.byteLength(testCase.expected))
            expect(zlib.gunzipSync(compressed).toString('utf8')).toBe(testCase.expected)
            if (testCase.path.startsWith('/assets/')) {
                expect(res.headers.get('Content-Length')).toBe(String(compressed.byteLength))
            }
        }
    })

    it('serves cached Brotli with exact Content-Length for immutable /assets/* when client accepts br', async () => {
        const app = buildApp(mode)
        for (const testCase of [
            { path: '/assets/index-test.js', expected: JS_BODY },
            { path: '/assets/index-test.css', expected: CSS_BODY }
        ]) {
            const first = await app.request(testCase.path, {
                headers: { 'Accept-Encoding': 'gzip, br' }
            })
            expect(first.status).toBe(200)
            expect(first.headers.get('Content-Encoding')).toBe('br')
            expect((first.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
            const firstBytes = Buffer.from(await first.arrayBuffer())
            expect(first.headers.get('Content-Length')).toBe(String(firstBytes.byteLength))
            expect(firstBytes.byteLength).toBeLessThan(Buffer.byteLength(testCase.expected))
            expect(zlib.brotliDecompressSync(firstBytes).toString('utf8')).toBe(testCase.expected)

            // Second request hits the in-memory cache and returns identical bytes + exact Content-Length.
            const second = await app.request(testCase.path, {
                headers: { 'Accept-Encoding': 'br' }
            })
            expect(second.status).toBe(200)
            expect(second.headers.get('Content-Encoding')).toBe('br')
            const secondBytes = Buffer.from(await second.arrayBuffer())
            expect(second.headers.get('Content-Length')).toBe(String(firstBytes.byteLength))
            expect(secondBytes).toEqual(firstBytes)

            // HEAD returns exact Content-Length with empty body.
            const head = await app.request(testCase.path, {
                method: 'HEAD',
                headers: { 'Accept-Encoding': 'br' }
            })
            expect(head.status).toBe(200)
            expect(head.headers.get('Content-Encoding')).toBe('br')
            expect(head.headers.get('Content-Length')).toBe(String(firstBytes.byteLength))
            expect((await head.arrayBuffer()).byteLength).toBe(0)
        }
    })

    it('prefers pre-compressed .br and .gz sidecars when present alongside immutable /assets/*', async () => {
        const sidecarDir = mkdtempSync(join(tmpdir(), 'hapi-web-sidecar-'))
        try {
            const indexPath = join(sidecarDir, 'index.html')
            const assetsDir = join(sidecarDir, 'assets')
            mkdirSync(assetsDir, { recursive: true })
            writeFileSync(indexPath, HTML_BODY)

            const rawJsPath = join(assetsDir, 'bundle-pre.js')
            const brJsPath = `${rawJsPath}.br`
            const gzJsPath = `${rawJsPath}.gz`
            const customBrPayload = zlib.brotliCompressSync(Buffer.from('// precompressed-br-sidecar\n' + JS_BODY))
            const customGzPayload = zlib.gzipSync(Buffer.from('// precompressed-gz-sidecar\n' + JS_BODY))
            writeFileSync(rawJsPath, JS_BODY)
            writeFileSync(brJsPath, customBrPayload)
            writeFileSync(gzJsPath, customGzPayload)

            const map = new Map<string, EmbeddedWebAsset>([
                ['/index.html', { path: '/index.html', sourcePath: indexPath, mimeType: 'text/html; charset=utf-8' }],
                ['/assets/bundle-pre.js', { path: '/assets/bundle-pre.js', sourcePath: rawJsPath, mimeType: 'text/javascript; charset=utf-8' }],
                ['/assets/bundle-pre.js.br', { path: '/assets/bundle-pre.js.br', sourcePath: brJsPath, mimeType: 'application/octet-stream' }],
                ['/assets/bundle-pre.js.gz', { path: '/assets/bundle-pre.js.gz', sourcePath: gzJsPath, mimeType: 'application/octet-stream' }]
            ])

            const app = createWebApp({
                getSyncEngine: () => null,
                getSseManager: () => null,
                getVisibilityTracker: () => null,
                jwtSecret: JWT_SECRET,
                store: newStore(),
                vapidPublicKey: 'test-vapid-public-key',
                embeddedAssetMap: mode === 'embeddedAssetMap' ? map : null,
                distDir: mode === 'distDir' ? sidecarDir : undefined
            })

            const brRes = await app.request('/assets/bundle-pre.js', {
                headers: { 'Accept-Encoding': 'gzip, br' }
            })
            expect(brRes.status).toBe(200)
            expect(brRes.headers.get('Content-Encoding')).toBe('br')
            expect(brRes.headers.get('Content-Length')).toBe(String(customBrPayload.byteLength))
            expect((brRes.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
            expect(zlib.brotliDecompressSync(Buffer.from(await brRes.arrayBuffer())).toString('utf8'))
                .toBe('// precompressed-br-sidecar\n' + JS_BODY)

            const gzRes = await app.request('/assets/bundle-pre.js', {
                headers: { 'Accept-Encoding': 'br;q=0, gzip;q=1' }
            })
            expect(gzRes.status).toBe(200)
            expect(gzRes.headers.get('Content-Encoding')).toBe('gzip')
            expect(gzRes.headers.get('Content-Length')).toBe(String(customGzPayload.byteLength))
            expect(zlib.gunzipSync(Buffer.from(await gzRes.arrayBuffer())).toString('utf8'))
                .toBe('// precompressed-gz-sidecar\n' + JS_BODY)
        } finally {
            rmSync(sidecarDir, { recursive: true, force: true })
        }
    })

    it('honors gzip;q=0 and omitted Accept-Encoding while still sending Vary: Accept-Encoding', async () => {
        const app = buildApp(mode)

        const refused = await app.request('/assets/index-test.js', {
            headers: { 'Accept-Encoding': 'gzip;q=0' }
        })
        expect(refused.status).toBe(200)
        expect(refused.headers.get('Content-Encoding')).toBeNull()
        expect((refused.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
        expect(await refused.text()).toBe(JS_BODY)

        const plain = await app.request('/assets/index-test.js')
        expect(plain.status).toBe(200)
        expect(plain.headers.get('Content-Encoding')).toBeNull()
        expect((plain.headers.get('Vary') ?? '').toLowerCase()).toContain('accept-encoding')
        expect(await plain.text()).toBe(JS_BODY)
    })

    it('leaves already-compressed binary PNG and WOFF2 assets uncompressed', async () => {
        const app = buildApp(mode)

        const pngRes = await app.request('/pwa-192x192.png', {
            headers: { 'Accept-Encoding': 'gzip' }
        })
        expect(pngRes.status).toBe(200)
        expect(pngRes.headers.get('Content-Encoding')).toBeNull()
        expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(PNG_BYTES)

        const woffRes = await app.request('/assets/fonts/test.woff2', {
            headers: { 'Accept-Encoding': 'gzip' }
        })
        expect(woffRes.status).toBe(200)
        expect(woffRes.headers.get('Content-Encoding')).toBeNull()
        expect(new Uint8Array(await woffRes.arrayBuffer())).toEqual(WOFF2_BYTES)
    })

    it('sets immutable cache for /assets/*, no-store for /sw.js, and no-cache for HTML and manifest', async () => {
        const app = buildApp(mode)

        const swRes = await app.request('/sw.js')
        expect(swRes.status).toBe(200)
        expect(swRes.headers.get('Cache-Control')).toBe('no-store, no-cache, must-revalidate')
        expect(swRes.headers.get('CDN-Cache-Control')).toBe('no-store')
        expect(swRes.headers.get('Cloudflare-CDN-Cache-Control')).toBe('no-store')

        const jsRes = await app.request('/assets/index-test.js')
        expect(jsRes.status).toBe(200)
        expect(jsRes.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable')

        for (const path of ['/', '/index.html', '/manifest.webmanifest', '/sessions/abc']) {
            const res = await app.request(path)
            expect(res.status).toBe(200)
            expect(res.headers.get('Cache-Control')).toBe('no-cache')
        }
    })

    it('returns 404 for missing /assets/* on GET and HEAD instead of falling through to index.html', async () => {
        const app = buildApp(mode)

        for (const method of ['GET', 'HEAD'] as const) {
            const missingAsset = await app.request('/assets/stale-chunk.js', { method })
            expect(missingAsset.status).toBe(404)

            const spaRoute = await app.request('/sessions/abc', { method })
            expect(spaRoute.status).toBe(200)
            expect(spaRoute.headers.get('Content-Type')).toContain('text/html')
            expect(spaRoute.headers.get('Cache-Control')).toBe('no-cache')
        }
    })
})

describe('CORS preflight maxAge and ETag headers', () => {
    it('returns Access-Control-Max-Age: 86400, allows if-none-match, and exposes ETag on /health and /api/*', async () => {
        const app = createWebApp({
            getSyncEngine: () => null,
            getSseManager: () => null,
            getVisibilityTracker: () => null,
            jwtSecret: JWT_SECRET,
            store: newStore(),
            vapidPublicKey: 'test-vapid-public-key',
            corsOrigins: ['https://hub.example.com'],
            embeddedAssetMap
        })

        for (const path of ['/health', '/api/sessions', '/api/machines']) {
            const res = await app.request(path, {
                method: 'OPTIONS',
                headers: {
                    Origin: 'https://hub.example.com',
                    'Access-Control-Request-Method': 'GET',
                    'Access-Control-Request-Headers': 'authorization, if-none-match'
                }
            })
            expect(res.status).toBe(204)
            expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://hub.example.com')
            expect(res.headers.get('Access-Control-Max-Age')).toBe('86400')
            expect((res.headers.get('Access-Control-Allow-Headers') ?? '').toLowerCase()).toContain('if-none-match')
        }

        const healthGet = await app.request('/health', {
            headers: { Origin: 'https://hub.example.com' }
        })
        expect(healthGet.status).toBe(200)
        expect((healthGet.headers.get('Access-Control-Expose-Headers') ?? '').toLowerCase()).toContain('etag')
    })
})

describe('StaticCompressionCache & Accept-Encoding negotiation', () => {
    it('negotiates br and gzip with q-value precedence', () => {
        expect(negotiateStaticEncodings(undefined)).toEqual([])
        expect(negotiateStaticEncodings('gzip, br')).toEqual(['br', 'gzip'])
        expect(negotiateStaticEncodings('gzip;q=1.0, br;q=0.5')).toEqual(['gzip', 'br'])
        expect(negotiateStaticEncodings('br;q=0, gzip;q=0.8')).toEqual(['gzip'])
        expect(negotiateStaticEncodings('*;q=1, br;q=0, gzip;q=0')).toEqual([])
        expect(negotiateStaticEncodings('*')).toEqual(['br', 'gzip'])
    })

    it('evicts least-recently-used entries to stay within the configured byte cap', () => {
        const cache = new StaticCompressionCache({ maxBytes: 100, maxEntryBytes: 60 })
        cache.set('a', new Uint8Array(40))
        cache.set('b', new Uint8Array(40))
        expect(cache.bytes).toBe(80)
        // Touch 'a' so 'b' becomes LRU.
        expect(cache.get('a')).not.toBeNull()
        cache.set('c', new Uint8Array(40))
        expect(cache.get('b')).toBeNull()
        expect(cache.get('a')).not.toBeNull()
        expect(cache.get('c')).not.toBeNull()
        expect(cache.bytes).toBe(80)
        // Oversized entry exceeding maxEntryBytes is skipped.
        cache.set('huge', new Uint8Array(70))
        expect(cache.get('huge')).toBeNull()
        expect(cache.bytes).toBe(80)
    })
})
