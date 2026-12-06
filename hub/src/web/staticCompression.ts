import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'
import zlib from 'node:zlib'
import type { EmbeddedWebAsset } from './embeddedAssets'

export type StaticEncoding = 'br' | 'gzip'

const DEFAULT_CACHE_MAX_BYTES = 32 * 1024 * 1024 // 32 MiB process-wide cap
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024 // 8 MiB single-asset cap
const MIN_COMPRESS_BYTES = 256
const BROTLI_QUALITY = 5
const GZIP_LEVEL = 6

const COMPRESSIBLE_STATIC_MIME_BY_EXT: Readonly<Record<string, string>> = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8'
}

/**
 * Parse `Accept-Encoding` with q-values (RFC 9110 §12.5.3) and return the
 * accepted static encodings ordered by client preference (`br` preferred over
 * `gzip` on equal weight).
 */
export function negotiateStaticEncodings(acceptEncoding: string | undefined): StaticEncoding[] {
    if (!acceptEncoding) {
        return []
    }

    let brQ: number | null = null
    let gzipQ: number | null = null
    let wildcardQ: number | null = null

    for (const part of acceptEncoding.split(',')) {
        const [rawName, ...params] = part.split(';')
        const name = rawName?.trim().toLowerCase()
        if (name !== 'br' && name !== 'gzip' && name !== '*') {
            continue
        }
        const qParam = params
            .map((param) => param.trim().toLowerCase())
            .find((param) => param.startsWith('q='))
        const parsed = qParam ? Number(qParam.slice(2)) : 1
        const q = Number.isFinite(parsed) ? parsed : 1
        if (name === 'br') {
            brQ = q
        } else if (name === 'gzip') {
            gzipQ = q
        } else {
            wildcardQ = q
        }
    }

    const effectiveBr = brQ ?? wildcardQ ?? 0
    const effectiveGzip = gzipQ ?? wildcardQ ?? 0

    const candidates: Array<{ encoding: StaticEncoding; q: number; rank: number }> = []
    if (effectiveBr > 0) {
        candidates.push({ encoding: 'br', q: effectiveBr, rank: 0 })
    }
    if (effectiveGzip > 0) {
        candidates.push({ encoding: 'gzip', q: effectiveGzip, rank: 1 })
    }

    candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.rank - b.rank))
    return candidates.map((entry) => entry.encoding)
}

/**
 * True for immutable hashed static assets under `/assets/` (excluding
 * `/assets/fonts/` which are non-hashed and mostly already-compressed WOFF2)
 * whose extension is compressible.
 */
export function isImmutableCompressibleAssetPath(requestPath: string): boolean {
    if (!requestPath.startsWith('/assets/') || requestPath.startsWith('/assets/fonts/')) {
        return false
    }
    const ext = extname(requestPath).toLowerCase()
    return ext in COMPRESSIBLE_STATIC_MIME_BY_EXT
}

export function getCompressibleStaticMimeType(requestPath: string): string | null {
    const ext = extname(requestPath).toLowerCase()
    return COMPRESSIBLE_STATIC_MIME_BY_EXT[ext] ?? null
}

function encodingExtension(encoding: StaticEncoding): '.br' | '.gz' {
    return encoding === 'br' ? '.br' : '.gz'
}

function compressBytes(raw: Uint8Array, encoding: StaticEncoding): Uint8Array {
    if (encoding === 'br') {
        return new Uint8Array(
            zlib.brotliCompressSync(raw, {
                params: {
                    [zlib.constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY
                }
            })
        )
    }
    return new Uint8Array(zlib.gzipSync(raw, { level: GZIP_LEVEL }))
}

/**
 * Bounded LRU cache holding pre-compressed `.br`/`.gz` copies of immutable
 * `/assets/*` payloads in memory so repeated requests avoid runtime Bun
 * compression CPU and always receive an exact `Content-Length`.
 */
export class StaticCompressionCache {
    private readonly entries = new Map<string, Uint8Array>()
    private totalBytes = 0
    private readonly maxBytes: number
    private readonly maxEntryBytes: number

    constructor(options?: { maxBytes?: number; maxEntryBytes?: number }) {
        this.maxBytes = options?.maxBytes ?? DEFAULT_CACHE_MAX_BYTES
        this.maxEntryBytes = options?.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
    }

    get bytes(): number {
        return this.totalBytes
    }

    get size(): number {
        return this.entries.size
    }

    get(key: string): Uint8Array | null {
        const existing = this.entries.get(key)
        if (!existing) {
            return null
        }
        // Refresh LRU order.
        this.entries.delete(key)
        this.entries.set(key, existing)
        return existing
    }

    set(key: string, value: Uint8Array): void {
        if (this.maxBytes <= 0 || value.byteLength > this.maxBytes || value.byteLength > this.maxEntryBytes) {
            return
        }
        const existing = this.entries.get(key)
        if (existing) {
            this.totalBytes -= existing.byteLength
            this.entries.delete(key)
        }
        while (this.totalBytes + value.byteLength > this.maxBytes && this.entries.size > 0) {
            const oldestKey = this.entries.keys().next().value as string | undefined
            if (oldestKey === undefined) {
                break
            }
            const oldest = this.entries.get(oldestKey)
            this.entries.delete(oldestKey)
            if (oldest) {
                this.totalBytes -= oldest.byteLength
            }
        }
        if (this.totalBytes + value.byteLength <= this.maxBytes) {
            this.entries.set(key, value)
            this.totalBytes += value.byteLength
        }
    }

    getOrCompress(key: string, encoding: StaticEncoding, readRaw: () => Uint8Array): Uint8Array | null {
        const cached = this.get(key)
        if (cached) {
            return cached
        }
        const raw = readRaw()
        if (raw.byteLength < MIN_COMPRESS_BYTES) {
            return null
        }
        const compressed = compressBytes(raw, encoding)
        if (compressed.byteLength >= raw.byteLength) {
            return null
        }
        this.set(key, compressed)
        return compressed
    }

    async getOrCompressAsync(
        key: string,
        encoding: StaticEncoding,
        readRaw: () => Promise<Uint8Array>
    ): Promise<Uint8Array | null> {
        const cached = this.get(key)
        if (cached) {
            return cached
        }
        const raw = await readRaw()
        if (raw.byteLength < MIN_COMPRESS_BYTES) {
            return null
        }
        const compressed = compressBytes(raw, encoding)
        if (compressed.byteLength >= raw.byteLength) {
            return null
        }
        this.set(key, compressed)
        return compressed
    }

    clear(): void {
        this.entries.clear()
        this.totalBytes = 0
    }
}

function tryStatFile(filePath: string): { size: number; mtimeMs: number } | null {
    try {
        const st = statSync(filePath)
        if (!st.isFile()) {
            return null
        }
        return { size: st.size, mtimeMs: st.mtimeMs }
    } catch {
        return null
    }
}

function buildCompressedResponse(
    body: Uint8Array | ReturnType<typeof Bun.file>,
    byteLength: number,
    method: string,
    mimeType: string,
    encoding: StaticEncoding,
    cacheHeaders: Record<string, string>
): Response {
    const headers: Record<string, string> = {
        'Content-Type': mimeType,
        'Content-Encoding': encoding,
        'Content-Length': String(byteLength),
        Vary: 'Accept-Encoding',
        ...cacheHeaders
    }
    if (method === 'HEAD') {
        return new Response(null, { status: 200, headers })
    }
    return new Response(body, { status: 200, headers })
}

/**
 * Serve an immutable embedded asset with pre-compressed `.br`/`.gz` sidecars
 * (from either the embedded manifest or disk) or the bounded in-memory
 * compression cache. Returns `null` to fall back to uncompressed serving.
 */
export async function tryServeCompressedEmbeddedAsset(options: {
    asset: EmbeddedWebAsset
    embeddedAssetMap: Map<string, EmbeddedWebAsset>
    method: string
    acceptEncoding: string | undefined
    cacheHeaders: Record<string, string>
    cache: StaticCompressionCache
}): Promise<Response | null> {
    const { asset, embeddedAssetMap, method, acceptEncoding, cacheHeaders, cache } = options
    if (!isImmutableCompressibleAssetPath(asset.path)) {
        return null
    }
    const preferred = negotiateStaticEncodings(acceptEncoding)
    if (preferred.length === 0) {
        return null
    }

    // 1. Prefer pre-compressed sidecar assets (zero CPU, exact Content-Length).
    for (const encoding of preferred) {
        const ext = encodingExtension(encoding)
        const embeddedSidecar = embeddedAssetMap.get(`${asset.path}${ext}`)
        if (embeddedSidecar) {
            const file = Bun.file(embeddedSidecar.sourcePath)
            const size = file.size
            if (size > 0) {
                return buildCompressedResponse(file, size, method, asset.mimeType, encoding, cacheHeaders)
            }
        }
        const diskSidecarPath = `${asset.sourcePath}${ext}`
        const diskSidecarStat = tryStatFile(diskSidecarPath)
        if (diskSidecarStat && diskSidecarStat.size > 0) {
            return buildCompressedResponse(
                Bun.file(diskSidecarPath),
                diskSidecarStat.size,
                method,
                asset.mimeType,
                encoding,
                cacheHeaders
            )
        }
    }

    // 2. Fallback: compress once into the bounded in-memory cache and reuse with
    //    zero CPU + exact Content-Length on subsequent requests.
    const chosenEncoding = preferred[0]!
    const sourceStat = tryStatFile(asset.sourcePath)
    const cacheKey = sourceStat
        ? `embedded:${asset.path}:${sourceStat.size}:${sourceStat.mtimeMs}:${chosenEncoding}`
        : `embedded:${asset.path}:${chosenEncoding}`

    let compressed: Uint8Array | null = null
    try {
        compressed = await cache.getOrCompressAsync(
            cacheKey,
            chosenEncoding,
            async () => new Uint8Array(await Bun.file(asset.sourcePath).bytes())
        )
    } catch {
        return null
    }
    if (!compressed) {
        return null
    }

    return buildCompressedResponse(
        compressed,
        compressed.byteLength,
        method,
        asset.mimeType,
        chosenEncoding,
        cacheHeaders
    )
}

/**
 * Safely resolve a request path under `distDir` without allowing traversal.
 */
function resolveSafeDistFilePath(distDir: string, requestPath: string): string | null {
    let decoded: string
    try {
        decoded = decodeURIComponent(requestPath)
    } catch {
        return null
    }
    if (decoded.includes('\0')) {
        return null
    }
    const rootResolved = resolve(distDir)
    const rel = decoded.replace(/^\/+/, '')
    const full = resolve(rootResolved, rel)
    if (full !== rootResolved && !full.startsWith(rootResolved + sep)) {
        return null
    }
    return full
}

/**
 * Serve an immutable `/assets/*` file from `distDir` using pre-compressed
 * `.br`/`.gz` disk sidecars or the bounded in-memory compression cache.
 * Returns `null` when the file is missing, non-compressible, or client refuses
 * compression (caller falls back to normal static handling / 404).
 */
export function tryServeCompressedDistAsset(options: {
    distDir: string
    requestPath: string
    method: string
    acceptEncoding: string | undefined
    cacheHeaders: Record<string, string>
    cache: StaticCompressionCache
}): Response | null {
    const { distDir, requestPath, method, acceptEncoding, cacheHeaders, cache } = options
    if (!isImmutableCompressibleAssetPath(requestPath)) {
        return null
    }
    const mimeType = getCompressibleStaticMimeType(requestPath)
    if (!mimeType) {
        return null
    }
    const preferred = negotiateStaticEncodings(acceptEncoding)
    if (preferred.length === 0) {
        return null
    }

    const fullPath = resolveSafeDistFilePath(distDir, requestPath)
    if (!fullPath || !existsSync(fullPath)) {
        return null
    }
    const baseStat = tryStatFile(fullPath)
    if (!baseStat) {
        return null
    }

    // 1. Prefer pre-compressed sidecar files on disk (`.br` / `.gz`).
    for (const encoding of preferred) {
        const sidecarPath = `${fullPath}${encodingExtension(encoding)}`
        const sidecarStat = tryStatFile(sidecarPath)
        if (sidecarStat && sidecarStat.size > 0) {
            return buildCompressedResponse(
                Bun.file(sidecarPath),
                sidecarStat.size,
                method,
                mimeType,
                encoding,
                cacheHeaders
            )
        }
    }

    // 2. Fallback: bounded in-memory compression cache.
    const chosenEncoding = preferred[0]!
    const cacheKey = `dist:${fullPath}:${baseStat.size}:${baseStat.mtimeMs}:${chosenEncoding}`

    let compressed: Uint8Array | null = null
    try {
        compressed = cache.getOrCompress(cacheKey, chosenEncoding, () => new Uint8Array(readFileSync(fullPath)))
    } catch {
        return null
    }
    if (!compressed) {
        return null
    }

    return buildCompressedResponse(
        compressed,
        compressed.byteLength,
        method,
        mimeType,
        chosenEncoding,
        cacheHeaders
    )
}
