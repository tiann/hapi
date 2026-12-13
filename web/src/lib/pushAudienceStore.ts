import type { PushAudience } from './pushAudience'

/**
 * Service-worker-side persistence for the app's current push audience.
 *
 * The audience arrives from the app via a postMessage and must survive
 * service-worker restarts: the worker can be replaced at any time while the
 * app keeps running, and a lost audience would make every tagged push look
 * "mismatched" and degrade to the generic notification. IndexedDB follows the
 * same pattern as the share-transfer store (`shareTransfer.ts`): a single
 * record under a fixed key, wrapped in typed put/get helpers.
 */

const DB_NAME = 'hapi-push-audience'
const DB_VERSION = 1
const STORE = 'audience'
const RECORD_KEY = 'current'

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
            const db = request.result
            if (!db.objectStoreNames.contains(STORE)) {
                db.createObjectStore(STORE)
            }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('Failed to open push-audience DB'))
    })
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<any> | null): Promise<T | null> {
    return new Promise((resolve, reject) => {
        openDb().then((db) => {
            const transaction = db.transaction(STORE, mode)
            const store = transaction.objectStore(STORE)
            const request = run(store)
            transaction.oncomplete = () => {
                db.close()
                resolve(request ? request.result : null)
            }
            transaction.onerror = () => {
                db.close()
                reject(transaction.error ?? new Error('push-audience tx failed'))
            }
            transaction.onabort = () => {
                db.close()
                reject(transaction.error ?? new Error('push-audience tx aborted'))
            }
        }, reject)
    })
}

type StoredPushAudienceRecord = {
    audience: PushAudience | null
    revision?: number
}

function parseStoredRecord(raw: unknown): StoredPushAudienceRecord | null {
    if (!raw || typeof raw !== 'object') return null
    if ('audience' in raw) {
        const rec = raw as { audience?: unknown; revision?: unknown }
        const cand = rec.audience as { ns?: unknown; sub?: unknown } | null | undefined
        const audience = cand && typeof cand === 'object' && typeof cand.ns === 'string' && typeof cand.sub === 'string'
            ? { ns: cand.ns, sub: cand.sub }
            : null
        const revision = typeof rec.revision === 'number' && Number.isFinite(rec.revision) ? rec.revision : undefined
        return { audience, revision }
    }
    const legacy = raw as { ns?: unknown; sub?: unknown }
    if (typeof legacy.ns === 'string' && typeof legacy.sub === 'string') {
        return { audience: { ns: legacy.ns, sub: legacy.sub } }
    }
    return null
}

/**
 * Store the app's current audience; null clears it (signed out / non-Access
 * token). Messages carrying an older revision than what is already stored are
 * ignored so a delayed post from a stale tab cannot revive a previous account.
 * A rejected write deletes the stored record in a separate transaction so a
 * stale audience cannot survive.
 */
export async function setStoredPushAudience(audience: PushAudience | null, revision?: number): Promise<void> {
    try {
        await tx<undefined>('readwrite', (store) => {
            const write = () => (audience === null && revision === undefined
                ? store.delete(RECORD_KEY)
                : store.put(revision === undefined ? { audience } : { audience, revision }, RECORD_KEY))
            if (revision === undefined) return write()
            const getReq = store.get(RECORD_KEY)
            getReq.onsuccess = () => {
                const existing = parseStoredRecord(getReq.result)
                if (existing?.revision !== undefined && revision < existing.revision) return
                write()
            }
            return null
        })
    } catch (error) {
        await tx<undefined>('readwrite', (store) => store.delete(RECORD_KEY)).catch(() => {})
        throw error
    }
}

/** The audience the app last reported, or null when none was stored. */
export async function getStoredPushAudience(): Promise<PushAudience | null> {
    const record = await tx<unknown>('readonly', (store) => store.get(RECORD_KEY))
    return parseStoredRecord(record)?.audience ?? null
}
