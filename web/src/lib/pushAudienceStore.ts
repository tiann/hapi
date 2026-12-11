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

/**
 * Store the app's current audience; null clears it (signed out / non-Access
 * token). A rejected write deletes the stored record in a separate
 * transaction: a stale audience would make the previous account's tagged
 * pushes match and show full content, while a deleted record makes them
 * generic until the next successful write.
 */
export async function setStoredPushAudience(audience: PushAudience | null): Promise<void> {
    try {
        await tx<undefined>('readwrite', (store) =>
            audience === null ? store.delete(RECORD_KEY) : store.put(audience, RECORD_KEY))
    } catch (error) {
        await tx<undefined>('readwrite', (store) => store.delete(RECORD_KEY)).catch(() => {})
        throw error
    }
}

/** The audience the app last reported, or null when none was stored. */
export async function getStoredPushAudience(): Promise<PushAudience | null> {
    const record = await tx<PushAudience | undefined>('readonly', (store) => store.get(RECORD_KEY))
    return record ?? null
}
