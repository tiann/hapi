import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GeneratedImageResponse } from '@hapi/protocol/apiTypes'
import { AGENT_MESSAGE_PAYLOAD_TYPE, isObject } from '@hapi/protocol'
import { unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'

const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000
const MAX_TOTAL_BYTES = 512 * 1024 * 1024
const PRUNE_INTERVAL_MS = 60 * 60 * 1000

/** The media id a chat message displays, if it is a generated-media message. */
export function getGeneratedMediaId(message: unknown): string | null {
    const record = unwrapRoleWrappedRecordEnvelope(message)
    if (record?.role !== 'agent' || !isObject(record.content)) return null
    const { type, data } = record.content
    if (type !== AGENT_MESSAGE_PAYLOAD_TYPE || !isObject(data) || data.type !== 'generated-image') return null
    return typeof data.imageId === 'string' && data.imageId ? data.imageId : null
}

/**
 * Short-lived copies of the media shown in chats. A session's CLI keeps the
 * bytes in memory only, so without a copy they are gone once it restarts.
 *
 * Entries are keyed by namespace and media id, not by session: a merged or
 * forked session shows the same rows under another session id.
 */
export class GeneratedMediaCache {
    private totalBytes = 0
    private pruneTimer: NodeJS.Timeout | null = null
    private readonly loading = new Map<string, Promise<GeneratedImageResponse>>()

    constructor(
        private readonly dir: string,
        private readonly limits = { maxAgeMs: MAX_AGE_MS, maxTotalBytes: MAX_TOTAL_BYTES }
    ) {}

    start(): void {
        const prune = () => void this.prune().catch((error) => console.warn('[media-cache] prune failed', error))
        prune()
        this.pruneTimer = setInterval(prune, PRUNE_INTERVAL_MS)
    }

    stop(): void {
        if (this.pruneTimer) clearInterval(this.pruneTimer)
        this.pruneTimer = null
    }

    /** Return the stored copy, or fetch the media and store it. */
    load(namespace: string, mediaId: string, fetch: () => Promise<GeneratedImageResponse>): Promise<GeneratedImageResponse> {
        const key = createHash('sha256').update(JSON.stringify([namespace, mediaId])).digest('hex')
        // A chat that is open asks for the media while the hub is still saving it.
        const running = this.loading.get(key)
        if (running) return running
        const load = this.readOrFetch(join(this.dir, key), fetch).finally(() => this.loading.delete(key))
        this.loading.set(key, load)
        return load
    }

    /** Keep unexpired files, newest first, for as long as they fit the size limit. */
    async prune(): Promise<void> {
        const names = await readdir(this.dir).catch(() => [])
        const files = (await Promise.all(names.map(async (name) => {
            const path = join(this.dir, name)
            const info = await stat(path).catch(() => null)
            return info ? [{ path, size: info.size, savedAt: info.mtimeMs }] : []
        }))).flat().sort((a, b) => b.savedAt - a.savedAt)

        const oldestAllowed = Date.now() - this.limits.maxAgeMs
        let kept = 0
        for (const file of files) {
            if (file.savedAt >= oldestAllowed && kept + file.size <= this.limits.maxTotalBytes) {
                kept += file.size
            } else {
                await rm(file.path, { force: true }).catch(() => { kept += file.size })
            }
        }
        this.totalBytes = kept
    }

    private async readOrFetch(path: string, fetch: () => Promise<GeneratedImageResponse>): Promise<GeneratedImageResponse> {
        const stored = await readEntry(path)
        if (stored) return stored
        const media = await fetch()
        if (media.success && media.content) {
            // Failing to keep a copy must not fail the request.
            await this.write(path, media).catch((error) => console.warn('[media-cache] write failed', error))
        }
        return media
    }

    private async write(path: string, { content = '', mimeType, fileName }: GeneratedImageResponse): Promise<void> {
        const entry = Buffer.concat([
            Buffer.from(`${JSON.stringify({ mimeType, fileName })}\n`),
            Buffer.from(content, 'base64')
        ])
        await mkdir(this.dir, { recursive: true, mode: 0o700 })
        const partial = `${path}.${randomUUID()}`
        try {
            await writeFile(partial, entry, { mode: 0o600 })
            await rename(partial, path)
        } catch (error) {
            // On a full disk, a leftover partial file would keep the last free space.
            await rm(partial, { force: true }).catch(() => {})
            throw error
        }
        this.totalBytes += entry.byteLength
        if (this.totalBytes > this.limits.maxTotalBytes) await this.prune()
    }
}

/** An entry is one line of JSON metadata followed by the raw bytes. */
async function readEntry(path: string): Promise<GeneratedImageResponse | null> {
    try {
        const entry = await readFile(path)
        const headerEnd = entry.indexOf('\n')
        const { mimeType, fileName } = JSON.parse(entry.toString('utf8', 0, headerEnd))
        return { success: true, content: entry.toString('base64', headerEnd + 1), mimeType, fileName }
    } catch {
        return null
    }
}
