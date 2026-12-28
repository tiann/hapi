import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import { constants, lstatSync, realpathSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { appendFile, chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { asString, isObject } from '@hapi/protocol'
import { configuration } from '@/configuration'
import { normalizeWindowsDriveRoot, resolveThroughDanglingLinks } from '@/api/machinePathPolicy'

export type BoundedFileReadFailureReason = 'too-large' | 'not-regular-file' | 'file-changed'

export class BoundedFileReadError extends Error {
    constructor(
        readonly reason: BoundedFileReadFailureReason,
        message: string,
        readonly size?: number,
    ) {
        super(message)
        this.name = 'BoundedFileReadError'
    }
}

/**
 * Read a regular file through one open descriptor: size is taken from the fd
 * (not a separate pathname `lstat`), then the buffer is allocated to that size
 * only. Rejects if the file grows/shrinks while reading so a TOCTOU swap cannot
 * force an unbounded `readFile` allocation. Non-blocking open prevents a FIFO
 * or other special file from hanging the caller before its type can be checked.
 */
export async function readBoundedRegularFile(path: string, maxBytes: number): Promise<Buffer> {
    // O_NONBLOCK prevents opening a POSIX FIFO without a writer from hanging
    // the session file RPC before the regular-file check can run. Windows does
    // not expose the same FIFO open semantics, so retain its normal read flag.
    const flags = process.platform === 'win32'
        ? 'r'
        : constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
    const handle = await open(path, flags)
    try {
        const info = await handle.stat()
        if (!info.isFile()) {
            throw new BoundedFileReadError('not-regular-file', 'Path is not a regular file')
        }
        if (info.size > maxBytes) {
            throw new BoundedFileReadError('too-large', 'File is too large to display inline', info.size)
        }
        const bytes = Buffer.alloc(info.size)
        for (let offset = 0; offset < bytes.length;) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
            if (bytesRead === 0) {
                throw new BoundedFileReadError('file-changed', 'File changed while reading', info.size)
            }
            offset += bytesRead
        }
        if ((await handle.stat()).size !== info.size) {
            throw new BoundedFileReadError('file-changed', 'File changed while reading', info.size)
        }
        return bytes
    } finally {
        await handle.close()
    }
}

export type GeneratedImageMetadata = {
    id: string
    fileName: string
    content: Buffer
    mimeType: string
    createdAt: number
}

export const MAX_GENERATED_IMAGE_BYTES = 25 * 1024 * 1024
/** Reject base64 strings that cannot fit under MAX_GENERATED_IMAGE_BYTES once decoded (+ padding). */
export const MAX_GENERATED_IMAGE_BASE64_CHARS = Math.ceil(MAX_GENERATED_IMAGE_BYTES * 4 / 3) + 4
const MAX_GENERATED_IMAGE_TOTAL_BYTES = 100 * 1024 * 1024
const MAX_GENERATED_IMAGE_COUNT = 100
const MAX_GENERATED_IMAGE_DISK_COUNT = 200
const MAX_GENERATED_IMAGE_DISK_BYTES = 256 * 1024 * 1024
const MAX_GENERATED_IMAGE_META_BYTES = 64 * 1024
const MAX_PENDING_SNAPSHOT_COUNT = 32
const MAX_PENDING_SNAPSHOT_BYTES = MAX_GENERATED_IMAGE_TOTAL_BYTES
const DEFAULT_DISK_WRITE_FLUSH_TIMEOUT_MS = 2_000
const CACHE_LOCK_TIMEOUT_MS = 10_000
const CACHE_LOCK_STALE_MS = 30_000
const CACHE_LOCK_EMPTY_STALE_MS = 5_000
const CACHE_LOCK_RETRY_MIN_MS = 10
const CACHE_LOCK_RETRY_JITTER_MS = 15
const GENERATED_MEDIA_CACHE_LOCK = '.hapi-generated-media-cache.lock'
export const GENERATED_MEDIA_CACHE_MARKER = '.hapi-generated-media-cache'
export const GENERATED_MEDIA_CACHE_ERROR = 'Access denied: path is inside the generated media cache'

const execFileAsync = promisify(execFile)
let cachedWindowsUserSid: string | null = null

type PersistedGeneratedImageMeta = {
    id: string
    fileName: string
    mimeType: string
    createdAt: number
}

/** Decode inline media base64 only after a cheap length gate (avoids huge Buffer allocations). */
export function decodeGeneratedImageBase64(data: string): Buffer | null {
    if (data.length > MAX_GENERATED_IMAGE_BASE64_CHARS) {
        return null
    }
    const bytes = Buffer.from(data, 'base64')
    if (bytes.byteLength > MAX_GENERATED_IMAGE_BYTES) {
        return null
    }
    return bytes
}

const generatedImages = new Map<string, GeneratedImageMetadata>()
const pendingDiskWrites = new Map<string, Promise<void>>()
const writtenDiskFilePaths = new Set<string>()
let diskWriteQueue: Promise<void> = Promise.resolve()
let cacheGeneration = 0
let tmpWriteSequence = 0
let generatedImageBytes = 0
let pendingDiskWriteCount = 0
let pendingDiskWriteBytes = 0
let generatedMediaSessionId: string | undefined
let hasMultipleMediaSessions = false
const unscopedMediaKey = randomUUID()

export function setGeneratedMediaSession(sessionId: string): void {
    if (generatedMediaSessionId && generatedMediaSessionId !== sessionId) {
        hasMultipleMediaSessions = true
    }
    if (!hasMultipleMediaSessions) generatedMediaSessionId = sessionId
}

export function resetGeneratedMediaSessionForTesting(): void {
    generatedMediaSessionId = undefined
    hasMultipleMediaSessions = false
}

function scopedMediaKey(id: string, sessionId = hasMultipleMediaSessions ? undefined : generatedMediaSessionId): string {
    return createHash('sha256')
        .update(JSON.stringify([configuration.apiUrl, configuration.cliApiToken || unscopedMediaKey, sessionId || unscopedMediaKey, id]))
        .digest('hex')
}

function resolveGeneratedMediaCacheDir(): string {
    const overrideDir = process.env.HAPI_GENERATED_MEDIA_CACHE_DIR?.trim()
    if (overrideDir) {
        return join(overrideDir.replace(/^~(?=$|[\\/])/, homedir()), 'generated-media')
    }
    const home = process.env.HAPI_HOME
        ? process.env.HAPI_HOME.replace(/^~(?=$|[\\/])/, homedir())
        : join(homedir(), '.hapi')
    return join(home, 'cache', 'generated-media')
}

function resolveDefaultGeneratedMediaCacheDirs(): string[] {
    const dirs = [resolveGeneratedMediaCacheDir()]
    if (process.env.HAPI_HOME) {
        dirs.push(join(process.env.HAPI_HOME.replace(/^~(?=$|[\\/])/, homedir()), 'cache', 'generated-media'))
    }
    dirs.push(join(homedir(), '.hapi', 'cache', 'generated-media'))
    return dirs
}

export function normalizePathForCacheComparison(targetPath: string): string {
    const normalized = normalizeWindowsDriveRoot(resolve(targetPath))
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

async function canonicalizePathForCacheCheck(targetPath: string): Promise<string> {
    const absolute = resolve(targetPath)
    try {
        return normalizePathForCacheComparison(await realpath(absolute))
    } catch {
        const resolved = await resolveThroughDanglingLinks(absolute).catch(() => absolute)
        return normalizePathForCacheComparison(resolved)
    }
}

export function isSameOrChildPath(target: string, root: string): boolean {
    const child = relative(root, target)
    return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
}

export async function hasGeneratedMediaCacheMarker(dirPath: string): Promise<boolean> {
    try {
        const info = await lstat(join(dirPath, GENERATED_MEDIA_CACHE_MARKER))
        return info.isFile()
    } catch {
        return false
    }
}

function hasGeneratedMediaCacheMarkerSync(dirPath: string): boolean {
    try {
        return lstatSync(join(dirPath, GENERATED_MEDIA_CACHE_MARKER)).isFile()
    } catch {
        return false
    }
}

async function hasGeneratedMediaCacheMarkerInAncestors(targetPath: string): Promise<boolean> {
    let current = targetPath
    for (;;) {
        if (await hasGeneratedMediaCacheMarker(current)) {
            return true
        }
        const parent = dirname(current)
        if (parent === current) {
            return false
        }
        current = parent
    }
}

export async function resolveCanonicalGeneratedMediaCacheDir(): Promise<string> {
    return canonicalizePathForCacheCheck(resolveGeneratedMediaCacheDir())
}

export async function resolveCanonicalGeneratedMediaCacheDirs(): Promise<string[]> {
    const canonical = await Promise.all(
        resolveDefaultGeneratedMediaCacheDirs().map((dir) => canonicalizePathForCacheCheck(dir)),
    )
    return [...new Set(canonical)]
}

export async function isPathWithinGeneratedMediaCache(targetPath: string): Promise<boolean> {
    const [canonicalTarget, canonicalCacheRoots] = await Promise.all([
        canonicalizePathForCacheCheck(targetPath),
        resolveCanonicalGeneratedMediaCacheDirs(),
    ])
    if (canonicalCacheRoots.some((root) => isSameOrChildPath(canonicalTarget, root))) {
        return true
    }
    return hasGeneratedMediaCacheMarkerInAncestors(canonicalTarget)
}

/**
 * Synchronous matcher for filtering streamed paths. Verdicts are memoized per
 * directory, so use one matcher per request.
 */
export async function createGeneratedMediaCachePathMatcher(): Promise<(targetPath: string) => boolean> {
    const cacheRoots = await resolveCanonicalGeneratedMediaCacheDirs()
    const canonicalVerdicts = new Map<string, boolean>()
    const requestedVerdicts = new Map<string, boolean>()
    const isCacheDir = (dir: string): boolean => {
        const known = canonicalVerdicts.get(dir)
        if (known !== undefined) return known
        const parent = dirname(dir)
        const verdict = cacheRoots.includes(dir)
            || hasGeneratedMediaCacheMarkerSync(dir)
            || (parent !== dir && isCacheDir(parent))
        canonicalVerdicts.set(dir, verdict)
        return verdict
    }
    return (targetPath) => {
        const dir = dirname(targetPath)
        let verdict = requestedVerdicts.get(dir)
        if (verdict === undefined) {
            let canonicalDir = dir
            try {
                canonicalDir = realpathSync(dir)
            } catch {
                // Vanished mid-search or not valid UTF-8: judge the path as given.
            }
            verdict = isCacheDir(normalizePathForCacheComparison(canonicalDir))
            requestedVerdicts.set(dir, verdict)
        }
        return verdict
    }
}

export function parseWindowsWhoamiSid(stdout: string): string | null {
    const match = /"(S-1-\d+(?:-\d+)+)"/.exec(stdout) ?? /\b(S-1-\d+(?:-\d+)+)\b/.exec(stdout)
    return match ? match[1]! : null
}

/**
 * Verify `icacls <dir>` output grants permissions only to the expected owner
 * SID (or matching account name) with no inherited ACEs from a shared parent.
 */
export function verifyWindowsOwnerOnlyAcl(
    icaclsOutput: string,
    cacheDir: string,
    ownerSid: string,
    ownerAccount?: string,
): boolean {
    const normalizedSid = ownerSid.toLowerCase()
    const normalizedAccount = ownerAccount?.trim().toLowerCase()
    const normalizedCacheDir = cacheDir.replace(/[\\/]+$/, '').toLowerCase()
    const lines = icaclsOutput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !/^successfully processed\b/i.test(line))
    if (lines.length === 0) return false
    let sawOwnerAce = false
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]!
        // icacls prints the path before the first ACE, separated by a space.
        let acePart = line
        if (i === 0) {
            if (!line.toLowerCase().startsWith(normalizedCacheDir)) return false
            acePart = line.slice(normalizedCacheDir.length).replace(/^[\\/]+/, '').trim()
        }
        const colonIndex = acePart.lastIndexOf(':')
        if (colonIndex <= 0) return false
        const principal = acePart.slice(0, colonIndex).trim().replace(/^\*/, '').toLowerCase()
        const rights = acePart.slice(colonIndex + 1).toLowerCase()
        if (rights.includes('(i)')) return false
        const matchesOwner = principal === normalizedSid || (normalizedAccount !== undefined && principal === normalizedAccount)
        if (!matchesOwner) return false
        sawOwnerAce = true
    }
    return sawOwnerAce
}

async function resolveWindowsUserIdentity(): Promise<{ sid: string; account?: string }> {
    const { stdout } = await execFileAsync('whoami', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true })
    const sid = cachedWindowsUserSid ?? parseWindowsWhoamiSid(stdout)
    if (!sid) throw new Error('Unable to resolve current Windows user SID for generated media cache')
    cachedWindowsUserSid = sid
    const accountMatch = /^"([^"]+)"/.exec(stdout.trim())
    return { sid, account: accountMatch ? accountMatch[1] : undefined }
}

async function ensureWindowsPrivateAcl(cacheDir: string): Promise<void> {
    const { sid, account } = await resolveWindowsUserIdentity()
    await execFileAsync(
        'icacls',
        [cacheDir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`],
        { windowsHide: true },
    )
    const { stdout } = await execFileAsync('icacls', [cacheDir], { windowsHide: true })
    if (!verifyWindowsOwnerOnlyAcl(stdout, cacheDir, sid, account)) {
        throw new Error('Generated media cache directory does not have owner-only Windows ACLs')
    }
}

async function isCacheLockStale(lockPath: string): Promise<boolean> {
    try {
        const info = await lstat(lockPath)
        const ageMs = Date.now() - info.mtimeMs
        const raw = await readFile(lockPath, 'utf8').catch(() => '')
        const pid = Number.parseInt(raw.trim(), 10)
        if (Number.isInteger(pid) && pid > 0) {
            try {
                process.kill(pid, 0)
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
                    return true
                }
            }
            return ageMs > CACHE_LOCK_STALE_MS
        }
        return ageMs > CACHE_LOCK_EMPTY_STALE_MS
    } catch (error) {
        return (error as NodeJS.ErrnoException).code !== 'ENOENT'
    }
}

async function withCacheDirLock<T>(cacheDir: string, operation: () => Promise<T>): Promise<T> {
    const lockPath = join(cacheDir, GENERATED_MEDIA_CACHE_LOCK)
    const deadline = Date.now() + CACHE_LOCK_TIMEOUT_MS
    let handle: Awaited<ReturnType<typeof open>> | null = null
    while (!handle) {
        try {
            handle = await open(lockPath, 'wx', 0o600)
            await handle.writeFile(`${process.pid}\n`)
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code !== 'EEXIST') throw error
            if (await isCacheLockStale(lockPath)) {
                await rm(lockPath, { force: true }).catch(() => undefined)
                continue
            }
            if (Date.now() >= deadline) {
                throw new Error('Timed out waiting for generated media cache lock')
            }
            const delay = CACHE_LOCK_RETRY_MIN_MS + Math.floor(Math.random() * CACHE_LOCK_RETRY_JITTER_MS)
            await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, delay))
        }
    }
    try {
        return await operation()
    } finally {
        await handle.close().catch(() => undefined)
        await rm(lockPath, { force: true }).catch(() => undefined)
    }
}

async function ensurePrivateCacheDir(cacheDir: string): Promise<void> {
    // Reject symlinked or non-directory cache entries before mkdir/chmod so
    // initialization never alters permissions or .gitignore on another directory.
    const existing = await lstat(cacheDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
    })
    if (existing && !existing.isDirectory()) {
        throw new Error('Generated media cache path is not a directory')
    }
    if (!existing) {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 })
        const created = await lstat(cacheDir)
        if (!created.isDirectory()) {
            throw new Error('Generated media cache path is not a directory')
        }
    }
    if (process.platform === 'win32') {
        await ensureWindowsPrivateAcl(cacheDir)
    } else {
        await chmod(cacheDir, 0o700)
    }
    const markerPath = join(cacheDir, GENERATED_MEDIA_CACHE_MARKER)
    try {
        await writeFile(markerPath, 'hapi-generated-media-cache\n', { flag: 'wx', mode: 0o600 })
        if (process.platform !== 'win32') await chmod(markerPath, 0o600)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    // Keep a cache inside a Git worktree out of commits. The last matching
    // rule wins, so appending also covers a file that already has other rules.
    const ignorePath = join(cacheDir, '.gitignore')
    const ignoreInfo = await lstat(ignorePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
    })
    // Git ignores a symlinked .gitignore, and appending would edit its target.
    if (ignoreInfo && !ignoreInfo.isFile()) throw new Error('Generated media cache ignore file is not a regular file')
    const rules = ignoreInfo ? await readFile(ignorePath, 'utf8') : ''
    if (rules.trimEnd().split(/\r?\n/).at(-1) !== '*') {
        await appendFile(ignorePath, rules && !rules.endsWith('\n') ? '\n*\n' : '*\n', { mode: 0o600 })
    }
}

async function writeFileAtomic(targetPath: string, data: string | Uint8Array): Promise<void> {
    tmpWriteSequence += 1
    const tmpPath = `${targetPath}.${process.pid}.${tmpWriteSequence}.tmp`
    try {
        await writeFile(tmpPath, data, { mode: 0o600 })
        await rename(tmpPath, targetPath)
    } catch (error) {
        await rm(tmpPath, { force: true }).catch(() => undefined)
        throw error
    }
}

type DiskSnapshot = { key: string; binPath: string; metaPath: string; size: number; mtimeMs: number }

async function listDiskSnapshots(cacheDir: string): Promise<{ snapshots: DiskSnapshot[]; totalBytes: number }> {
    const entries = await readdir(cacheDir, { withFileTypes: true }).catch(() => [])
    const snapshots: DiskSnapshot[] = []
    let totalBytes = 0

    for (const entry of entries) {
        if (!entry.isFile()) continue
        const temporary = /^[a-f0-9]{64}\.(?:bin|json)\.(\d+)\.\d+\.tmp$/.exec(entry.name)
        if (temporary) {
            let active = true
            try {
                process.kill(Number(temporary[1]), 0)
            } catch (error) {
                active = (error as NodeJS.ErrnoException).code !== 'ESRCH'
            }
            if (!active) await rm(join(cacheDir, entry.name), { force: true }).catch(() => undefined)
            continue
        }
        if (!/^[a-f0-9]{64}\.bin$/.test(entry.name)) continue
        const key = entry.name.slice(0, -4)
        const binPath = join(cacheDir, entry.name)
        const metaPath = join(cacheDir, `${key}.json`)
        const info = await stat(binPath).catch(() => null)
        if (!info || !info.isFile()) continue
        totalBytes += info.size
        snapshots.push({ key, binPath, metaPath, size: info.size, mtimeMs: info.mtimeMs })
    }
    return { snapshots, totalBytes }
}

async function pruneDiskCache(cacheDir: string, generation: number): Promise<void> {
    if (generation !== cacheGeneration) return
    let { snapshots, totalBytes } = await listDiskSnapshots(cacheDir)
    if (snapshots.length > MAX_GENERATED_IMAGE_DISK_COUNT || totalBytes > MAX_GENERATED_IMAGE_DISK_BYTES) {
        snapshots.sort((a, b) => a.mtimeMs - b.mtimeMs)
        let remainingCount = snapshots.length
        for (const snap of snapshots) {
            if (generation !== cacheGeneration) return
            if (remainingCount <= MAX_GENERATED_IMAGE_DISK_COUNT && totalBytes <= MAX_GENERATED_IMAGE_DISK_BYTES) {
                break
            }
            await rm(snap.binPath, { force: true }).catch(() => undefined)
            await rm(snap.metaPath, { force: true }).catch(() => undefined)
            writtenDiskFilePaths.delete(snap.binPath)
            writtenDiskFilePaths.delete(snap.metaPath)
            remainingCount -= 1
            totalBytes -= snap.size
        }
    }
}

function scheduleSnapshotWrite(metadata: GeneratedImageMetadata, key: string, sessionId?: string, keepExisting = false): void {
    if (!sessionId || !configuration.cliApiToken) return
    const byteLength = metadata.content.byteLength
    if (
        pendingDiskWriteCount >= MAX_PENDING_SNAPSHOT_COUNT
        || pendingDiskWriteBytes + byteLength > MAX_PENDING_SNAPSHOT_BYTES
    ) {
        return
    }

    const generation = cacheGeneration
    const cacheDir = resolveGeneratedMediaCacheDir()
    const binPath = join(cacheDir, `${key}.bin`)
    const metaPath = join(cacheDir, `${key}.json`)
    const payload: PersistedGeneratedImageMeta = {
        id: metadata.id,
        fileName: metadata.fileName,
        mimeType: metadata.mimeType,
        createdAt: metadata.createdAt
    }

    pendingDiskWriteCount += 1
    pendingDiskWriteBytes += byteLength

    const task = diskWriteQueue.then(async () => {
        if (generation !== cacheGeneration) return
        await ensurePrivateCacheDir(cacheDir)
        await withCacheDirLock(cacheDir, async () => {
            if (generation !== cacheGeneration) return
            if (keepExisting) {
                const { snapshots, totalBytes } = await listDiskSnapshots(cacheDir)
                const existing = snapshots.find((snap) => snap.key === key)
                const nextCount = existing ? snapshots.length : snapshots.length + 1
                const nextBytes = totalBytes - (existing?.size ?? 0) + byteLength
                if (nextCount > MAX_GENERATED_IMAGE_DISK_COUNT || nextBytes > MAX_GENERATED_IMAGE_DISK_BYTES) return
            }
            if (generation !== cacheGeneration) return
            writtenDiskFilePaths.add(binPath)
            writtenDiskFilePaths.add(metaPath)
            await writeFileAtomic(binPath, metadata.content)
            if (generation !== cacheGeneration) {
                await rm(binPath, { force: true }).catch(() => undefined)
                writtenDiskFilePaths.delete(binPath)
                return
            }
            await writeFileAtomic(metaPath, JSON.stringify(payload))
            if (generation !== cacheGeneration) {
                await rm(binPath, { force: true }).catch(() => undefined)
                await rm(metaPath, { force: true }).catch(() => undefined)
                writtenDiskFilePaths.delete(binPath)
                writtenDiskFilePaths.delete(metaPath)
                return
            }
            await pruneDiskCache(cacheDir, generation)
        })
    }).catch(() => undefined)

    diskWriteQueue = task
    pendingDiskWrites.set(key, task)
    void task.finally(() => {
        pendingDiskWriteCount = Math.max(0, pendingDiskWriteCount - 1)
        pendingDiskWriteBytes = Math.max(0, pendingDiskWriteBytes - byteLength)
        if (pendingDiskWrites.get(key) === task) {
            pendingDiskWrites.delete(key)
        }
    })
}

function storeInMemoryGeneratedImage(metadata: GeneratedImageMetadata, key: string): void {
    const previous = generatedImages.get(key)
    if (previous) {
        generatedImageBytes -= previous.content.byteLength
        generatedImages.delete(key)
    }
    generatedImages.set(key, metadata)
    generatedImageBytes += metadata.content.byteLength
    evictOldGeneratedImages()
}

export function detectImageMimeType(bytes: Uint8Array): string | null {
    if (bytes.length >= 8
        && bytes[0] === 0x89
        && bytes[1] === 0x50
        && bytes[2] === 0x4e
        && bytes[3] === 0x47
        && bytes[4] === 0x0d
        && bytes[5] === 0x0a
        && bytes[6] === 0x1a
        && bytes[7] === 0x0a) {
        return 'image/png'
    }

    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg'
    }

    if (bytes.length >= 6) {
        const header = ascii(bytes, 0, 6)
        if (header === 'GIF87a' || header === 'GIF89a') {
            return 'image/gif'
        }
    }

    if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') {
        return 'image/webp'
    }

    if (bytes.length >= 12
        && bytes[0] === 0x00
        && bytes[1] === 0x00
        && bytes[2] === 0x00
        && ascii(bytes, 4, 8) === 'ftyp'
        && (ascii(bytes, 8, 12) === 'avif' || ascii(bytes, 8, 12) === 'avis')) {
        return 'image/avif'
    }

    return null
}

const MP4_FTYP_BRANDS = new Set([
    'isom',
    'iso2',
    'iso3',
    'iso4',
    'iso5',
    'iso6',
    'mp41',
    'mp42',
    'mp71',
    'avc1',
    'avc3',
    'hev1',
    'hvc1',
    'mmp4',
    'dash',
    'msnv',
    'ndas',
    'ndsc',
    'ndsh',
    'ndsm',
    'ndsp',
    'ndss',
    'ndxc',
    'ndxh',
    'ndxm',
    'ndxp',
    'ndxs',
])

/** EBML DocType (element 0x4282) from the first header bytes; null if absent/unreadable. */
function readEbmlDocType(bytes: Uint8Array): string | null {
    const limit = Math.min(bytes.length, 128)
    for (let i = 4; i + 3 < limit; i += 1) {
        if (bytes[i] !== 0x42 || bytes[i + 1] !== 0x82) {
            continue
        }
        const sizeByte = bytes[i + 2]
        // Single-byte VINT: high bit set, length in low 7 bits.
        if ((sizeByte & 0x80) === 0) {
            continue
        }
        const len = sizeByte & 0x7f
        if (len === 0 || i + 3 + len > limit) {
            continue
        }
        return ascii(bytes, i + 3, i + 3 + len)
    }
    return null
}

export function detectVideoMimeType(bytes: Uint8Array): string | null {
    if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
        const brand = ascii(bytes, 8, 12)
        if (MP4_FTYP_BRANDS.has(brand)) {
            return 'video/mp4'
        }
        return null
    }

    if (bytes.length >= 4
        && bytes[0] === 0x1a
        && bytes[1] === 0x45
        && bytes[2] === 0xdf
        && bytes[3] === 0xa3) {
        // EBML is shared by WebM and Matroska/MKV — only accept DocType webm.
        if (readEbmlDocType(bytes) === 'webm') {
            return 'video/webm'
        }
        return null
    }

    return null
}

export function detectAudioMimeType(bytes: Uint8Array): string | null {
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') {
        return 'audio/wav'
    }

    if (bytes.length >= 4 && ascii(bytes, 0, 4) === 'fLaC') {
        return 'audio/flac'
    }

    if (bytes.length >= 32 && ascii(bytes, 0, 4) === 'OggS') {
        const probe = ascii(bytes, 0, Math.min(bytes.length, 96))
        if (probe.includes('OpusHead') || probe.includes('vorbis') || probe.includes('Speex')) {
            return 'audio/ogg'
        }
    }

    if (bytes.length >= 3 && ascii(bytes, 0, 3) === 'ID3') {
        return 'audio/mpeg'
    }

    if (bytes.length >= 3
        && bytes[0] === 0xff
        && (bytes[1] & 0xe0) === 0xe0
        && (bytes[1] & 0x18) !== 0x08
        && (bytes[1] & 0x06) !== 0
        && (bytes[2] & 0xf0) !== 0
        && (bytes[2] & 0xf0) !== 0xf0
        && (bytes[2] & 0x0c) !== 0x0c) {
        return 'audio/mpeg'
    }

    if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
        const brand = ascii(bytes, 8, 12)
        if (brand === 'M4A ' || brand === 'M4B ' || brand === 'M4P ') {
            return 'audio/mp4'
        }
    }

    return null
}

function detectIsoBmffTrackKind(bytes: Uint8Array): 'audio' | 'video' | null {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let hasAudio = false
    let hasVideo = false

    function visitBoxes(start: number, end: number, parent: 'root' | 'moov' | 'trak' | 'mdia'): boolean {
        let offset = start
        for (; offset + 8 <= end;) {
            const size32 = buffer.readUInt32BE(offset)
            const type = ascii(bytes, offset + 4, offset + 8)
            let headerSize = 8
            let boxSize: number
            if (size32 === 0) {
                boxSize = end - offset
            } else if (size32 === 1) {
                if (offset + 16 > end) return false
                const extendedSize = buffer.readBigUInt64BE(offset + 8)
                if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) return false
                headerSize = 16
                boxSize = Number(extendedSize)
            } else {
                boxSize = size32
            }
            if (boxSize < headerSize || boxSize > end - offset) return false

            const payloadStart = offset + headerSize
            const boxEnd = offset + boxSize
            if (parent === 'root' && type === 'moov') {
                if (!visitBoxes(payloadStart, boxEnd, 'moov')) return false
            } else if (parent === 'moov' && type === 'trak') {
                if (!visitBoxes(payloadStart, boxEnd, 'trak')) return false
            } else if (parent === 'trak' && type === 'mdia') {
                if (!visitBoxes(payloadStart, boxEnd, 'mdia')) return false
            } else if (parent === 'mdia' && type === 'hdlr') {
                if (boxSize < headerSize + 12) return false
                const handlerType = ascii(bytes, payloadStart + 8, payloadStart + 12)
                if (handlerType === 'soun') hasAudio = true
                if (handlerType === 'vide') hasVideo = true
            }

            offset = boxEnd
        }
        return offset === end
    }

    if (!visitBoxes(0, bytes.length, 'root')) return null
    if (hasVideo) return 'video'
    if (hasAudio) return 'audio'
    return null
}

export function isInlineMediaMimeType(mimeType: string): boolean {
    return mimeType.startsWith('image/') || mimeType.startsWith('video/') || mimeType.startsWith('audio/')
}

function preserveSourceExtension(fileName: string, path: string): string {
    const sourceExtension = extname(basename(path))
    if (!sourceExtension || extname(fileName)) {
        return fileName
    }
    return `${fileName}${sourceExtension}`
}

export function detectDisplayMediaMimeType(bytes: Uint8Array): string {
    const imageMimeType = detectImageMimeType(bytes)
    if (imageMimeType) return imageMimeType

    if (bytes.length >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
        const trackKind = detectIsoBmffTrackKind(bytes)
        if (trackKind === 'video') return 'video/mp4'
        if (trackKind === 'audio') return 'audio/mp4'
        return detectAudioMimeType(bytes) ?? 'application/octet-stream'
    }

    return detectVideoMimeType(bytes)
        ?? detectAudioMimeType(bytes)
        ?? 'application/octet-stream'
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
    return String.fromCharCode(...bytes.subarray(start, end))
}

export function registerGeneratedImage(args: { id: string; path: string; mimeType: string; bytes: Uint8Array; fileName?: string | null; sessionId?: string; keepExisting?: boolean }): GeneratedImageMetadata {
    const content = Buffer.from(args.bytes)
    if (content.byteLength > MAX_GENERATED_IMAGE_BYTES) {
        throw new Error('File is too large to display inline')
    }

    if (!isInlineMediaMimeType(args.mimeType) && args.mimeType !== 'application/octet-stream') {
        throw new Error('Unsupported generated media MIME type')
    }

    const fallbackFileName = basename(args.path) || `${args.id}.png`
    const metadata: GeneratedImageMetadata = {
        id: args.id,
        fileName: preserveSourceExtension(args.fileName || fallbackFileName, args.path),
        content,
        mimeType: args.mimeType,
        createdAt: Date.now()
    }
    const sessionId = args.sessionId ?? (hasMultipleMediaSessions ? undefined : generatedMediaSessionId)
    const key = scopedMediaKey(metadata.id, sessionId)
    storeInMemoryGeneratedImage(metadata, key)
    scheduleSnapshotWrite(metadata, key, sessionId, args.keepExisting)

    return metadata
}

function evictOldGeneratedImages(): void {
    while (generatedImages.size > MAX_GENERATED_IMAGE_COUNT || generatedImageBytes > MAX_GENERATED_IMAGE_TOTAL_BYTES) {
        const oldestId = generatedImages.keys().next().value
        if (!oldestId) break
        const oldest = generatedImages.get(oldestId)
        if (oldest) {
            generatedImageBytes -= oldest.content.byteLength
        }
        generatedImages.delete(oldestId)
    }
}

export function getGeneratedImage(id: string, sessionId = hasMultipleMediaSessions ? undefined : generatedMediaSessionId): GeneratedImageMetadata | null {
    const key = scopedMediaKey(id, sessionId)
    const existing = generatedImages.get(key) ?? null
    if (!existing) {
        return null
    }
    generatedImages.delete(key)
    generatedImages.set(key, existing)
    return existing
}

async function readPersistedGeneratedImage(
    id: string,
    key: string,
    options?: { touch?: boolean },
): Promise<GeneratedImageMetadata | null> {
    const cacheDir = resolveGeneratedMediaCacheDir()
    const binPath = join(cacheDir, `${key}.bin`)
    const metaPath = join(cacheDir, `${key}.json`)

    try {
        const metaBytes = await readBoundedRegularFile(metaPath, MAX_GENERATED_IMAGE_META_BYTES)
        const parsed = JSON.parse(metaBytes.toString('utf8')) as Partial<PersistedGeneratedImageMeta>
        if (
            !parsed
            || parsed.id !== id
            || typeof parsed.fileName !== 'string'
            || typeof parsed.mimeType !== 'string'
            || typeof parsed.createdAt !== 'number'
            || (!isInlineMediaMimeType(parsed.mimeType) && parsed.mimeType !== 'application/octet-stream')
        ) {
            return null
        }
        const content = await readBoundedRegularFile(binPath, MAX_GENERATED_IMAGE_BYTES)
        const metadata: GeneratedImageMetadata = {
            id,
            fileName: parsed.fileName,
            content,
            mimeType: parsed.mimeType,
            createdAt: parsed.createdAt
        }
        if (options?.touch) {
            const now = new Date()
            await utimes(binPath, now, now).catch(() => undefined)
        }
        return metadata
    } catch {
        return null
    }
}

/**
 * Confirm a registered snapshot is readable on disk, retrying the write from
 * memory when an earlier one was skipped or failed.
 */
export async function ensureGeneratedImagePersisted(
    id: string,
    sessionId = hasMultipleMediaSessions ? undefined : generatedMediaSessionId,
    keepExisting = false,
): Promise<boolean> {
    if (!sessionId || !configuration.cliApiToken) return false
    const key = scopedMediaKey(id, sessionId)
    const isPersisted = async () => {
        await pendingDiskWrites.get(key)
        return (await readPersistedGeneratedImage(id, key, { touch: false })) !== null
    }
    if (await isPersisted()) return true
    const cached = getGeneratedImage(id, sessionId)
    if (!cached) return false
    scheduleSnapshotWrite(cached, key, sessionId, keepExisting)
    return isPersisted()
}

export async function resolveGeneratedImage(id: string, sessionId = hasMultipleMediaSessions ? undefined : generatedMediaSessionId): Promise<GeneratedImageMetadata | null> {
    const key = scopedMediaKey(id, sessionId)
    const cached = getGeneratedImage(id, sessionId)
    if (cached) {
        return cached
    }
    const pendingWrite = pendingDiskWrites.get(key)
    if (pendingWrite) {
        await pendingWrite
        const afterWrite = getGeneratedImage(id, sessionId)
        if (afterWrite) {
            return afterWrite
        }
    }

    if (!sessionId || !configuration.cliApiToken) return null
    const cacheDir = resolveGeneratedMediaCacheDir()
    try {
        await ensurePrivateCacheDir(cacheDir)
    } catch {
        return null
    }
    const metadata = await readPersistedGeneratedImage(id, key, { touch: true })
    if (!metadata) return null
    storeInMemoryGeneratedImage(metadata, key)
    return metadata
}

export function resetGeneratedImageMemoryCacheForTesting(): void {
    generatedImages.clear()
    generatedImageBytes = 0
}

export async function flushGeneratedImageDiskWrites(timeoutMs = DEFAULT_DISK_WRITE_FLUSH_TIMEOUT_MS): Promise<boolean> {
    const queue = diskWriteQueue
    if (timeoutMs <= 0) {
        return pendingDiskWriteCount === 0
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        return await Promise.race([
            queue.then(() => true),
            new Promise<boolean>((resolveFlush) => {
                timer = setTimeout(() => resolveFlush(false), timeoutMs)
                timer.unref?.()
            })
        ])
    } finally {
        if (timer !== undefined) clearTimeout(timer)
    }
}

export async function flushGeneratedImageDiskWritesForTesting(): Promise<void> {
    await diskWriteQueue
}

export function clearGeneratedImages(): void {
    cacheGeneration += 1
    generatedImages.clear()
    pendingDiskWrites.clear()
    generatedImageBytes = 0
    for (const filePath of writtenDiskFilePaths) {
        try {
            rmSync(filePath, { force: true })
        } catch {
            // ignore cleanup errors in tests
        }
    }
    writtenDiskFilePaths.clear()
}

export async function registerGeneratedImageFromPath(args: {
    id?: string
    path: string
    fileName?: string | null
    sessionId?: string
    contentAddressed?: boolean
    /** With contentAddressed: admit the source only if it still produces this ID. */
    expectedId?: string
    /** Write to disk only if that evicts no other snapshot. */
    keepExisting?: boolean
}): Promise<GeneratedImageMetadata | null> {
    try {
        if (args.contentAddressed && args.id) {
            const legacy = await resolveGeneratedImage(args.id, args.sessionId)
            if (legacy) return legacy
        }
        const bytes = await readBoundedRegularFile(args.path, MAX_GENERATED_IMAGE_BYTES)
        const mimeType = detectImageMimeType(bytes) ?? detectVideoMimeType(bytes)
        if (!mimeType) {
            throw new Error('Unsupported inline media content')
        }
        const id = args.contentAddressed && args.id
            ? createHash('sha256').update(args.id).update(bytes).digest('hex')
            : args.id ?? randomUUID()
        if (args.expectedId && id !== args.expectedId) return null
        return registerGeneratedImage({
            id,
            path: args.path,
            fileName: args.fileName,
            sessionId: args.sessionId,
            keepExisting: args.keepExisting,
            mimeType,
            bytes
        })
    } catch {
        return null
    }
}

function parseAcpImageUri(uri: string): string | null {
    if (uri.startsWith('file://')) {
        try {
            return fileURLToPath(uri)
        } catch {
            return null
        }
    }
    if (/^https?:\/\//i.test(uri)) {
        return null
    }
    return uri
}

/** Bound safe display name from an ACP uri/url — never reuse raw data/signed URLs. */
export function safeAcpFileName(uri: string | undefined | null): string | null {
    if (!uri) return null
    try {
        if (uri.startsWith('file://')) {
            try {
                return basename(fileURLToPath(uri)).slice(0, 255) || null
            } catch {
                const parsed = new URL(uri)
                if (
                    parsed.protocol === 'file:'
                    && (!parsed.hostname || parsed.hostname.toLowerCase() === 'localhost')
                    && parsed.pathname.startsWith('/')
                ) {
                    return posix.basename(decodeURIComponent(parsed.pathname)).slice(0, 255) || null
                }
                return null
            }
        }
        if (/^https?:\/\//i.test(uri)) {
            const name = basename(new URL(uri).pathname)
            return name.slice(0, 255) || null
        }
        // Reject scheme-bearing forms (data:, blob:, etc.) — only bare paths.
        if (!uri.includes(':')) {
            return basename(uri).slice(0, 255) || null
        }
    } catch {
        return null
    }
    return null
}

export function registerGeneratedImageFromAcpBlock(block: unknown): GeneratedImageMetadata | null {
    if (!isObject(block) || block.type !== 'image') {
        return null
    }

    const data = asString(block.data)
    const declaredMimeType = asString(block.mimeType ?? block.mime_type)
    const uri = asString(block.uri ?? block.url)

    if (data) {
        const bytes = decodeGeneratedImageBase64(data)
        if (!bytes) {
            return null
        }
        const sniffedMimeType = detectImageMimeType(bytes)
        if (!sniffedMimeType) {
            return null
        }
        if (declaredMimeType && declaredMimeType !== sniffedMimeType) {
            return null
        }
        const localPath = uri ? parseAcpImageUri(uri) : null
        const fileName = safeAcpFileName(uri) ?? `generated-${randomUUID()}.png`
        return registerGeneratedImage({
            id: randomUUID(),
            path: localPath ?? fileName,
            fileName,
            mimeType: sniffedMimeType,
            bytes
        })
    }

    // URI-only ACP image blocks are not permission-gated. Local-path display must
    // go through display_image / display_video / display_media MCP tools (approval_mode: prompt).
    return null
}
