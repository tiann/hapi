import { stat, statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
    STORAGE_CLEANUP_DAYS,
    type SqliteStorageUsageResponse,
    type StorageUsageResponse
} from '@hapi/protocol/apiTypes'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Store } from '../../store'
import { StorageUsageService } from '../../sync/storageUsageService'
import type { SyncEngine } from '../../sync/syncEngine'
import type { WebAppEnv } from '../middleware/auth'
import { requireSyncEngine } from './guards'

const cleanupSchema = z.object({
    olderThanDays: z.literal(STORAGE_CLEANUP_DAYS),
    agent: z.string().min(1).optional(),
    sessions: z.number().int().positive()
})

async function fileSize(path: string, required = false): Promise<number> {
    try {
        return (await stat(path)).size
    } catch (error) {
        if (!required && error instanceof Error && 'code' in error && error.code === 'ENOENT') return 0
        throw error
    }
}

async function sqliteSizes(dbPath: string): Promise<SqliteStorageUsageResponse> {
    const [databaseBytes, walBytes, shmBytes] = await Promise.all([
        fileSize(dbPath, true),
        fileSize(`${dbPath}-wal`),
        fileSize(`${dbPath}-shm`),
    ])
    return { path: dbPath, databaseBytes, walBytes, shmBytes, totalBytes: databaseBytes + walBytes + shmBytes }
}

async function freeDiskBytes(dbPath: string): Promise<number | null> {
    try {
        const { bavail, bsize } = await statfs(dirname(dbPath))
        return bavail * bsize
    } catch {
        return null
    }
}

export function createStorageRoutes(
    dbPath: string,
    store: Store,
    getSyncEngine: () => SyncEngine | null
): Hono<WebAppEnv> {
    const app = new Hono<WebAppEnv>()
    const usageService = new StorageUsageService(store)

    app.use('/storage/*', async (c, next) => {
        if (c.get('namespace') !== 'default') {
            return c.json({ error: 'Storage usage is only available to the hub owner' }, 403)
        }
        c.header('Cache-Control', 'no-store')
        return await next()
    })

    // The iOS and Android apps read this shape.
    app.get('/storage/sqlite', async (c) => {
        try {
            return c.json(await sqliteSizes(dbPath))
        } catch (error) {
            return c.json({
                error: error instanceof Error ? error.message : 'Failed to read SQLite storage usage'
            }, 500)
        }
    })

    app.get('/storage/usage', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        try {
            const [{ path, totalBytes }, freeBytes] = await Promise.all([sqliteSizes(dbPath), freeDiskBytes(dbPath)])
            const response: StorageUsageResponse = {
                path,
                totalBytes,
                freeBytes,
                ...usageService.getUsage(engine, c.get('namespace'))
            }
            return c.json(response)
        } catch (error) {
            return c.json({
                error: error instanceof Error ? error.message : 'Failed to read storage usage'
            }, 500)
        }
    })

    app.post('/storage/cleanup', async (c) => {
        const engine = requireSyncEngine(c, getSyncEngine)
        if (engine instanceof Response) return engine
        const parsed = cleanupSchema.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) return c.json({ error: 'Invalid body' }, 400)
        const result = usageService.startCleanup(engine, c.get('namespace'), parsed.data)
        return 'error' in result ? c.json(result, 409) : c.json(result, 202)
    })

    return app
}
