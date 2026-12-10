import { randomId } from '@/lib/randomId'

const DB_NAME = 'hapi-composer-drafts'
const DB_VERSION = 1
const STORE = 'attachments'
const MAX_DRAFTS = 50

type StoredAttachment = {
    id: string
    name: string
    type: string
    lastModified: number
    blob: Blob
    path?: string
    previewUrl?: string
    uploadSessionId?: string
    moveId?: string
}

type StoredAttachmentDraft = {
    sessionId: string
    files: StoredAttachment[]
    updatedAt: number
    moveId?: string
}

export type AttachmentMoveRollback = {
    id: string
    savedTarget?: StoredAttachmentDraft
    movedFileIds: ReadonlySet<string>
    committed?: boolean
}

const cache = new Map<string, StoredAttachmentDraft>()
const restoredUploadMetadata = new WeakMap<File, RestoredUploadMetadata>()
const attachmentMoves = new WeakMap<File, string>()
const pendingWrites = new Map<string, Promise<void>>()

export type AttachmentDraftInput = {
    id: string
    file: File
    path?: string
    previewUrl?: string
    uploadSessionId?: string
}

export type RestoredUploadMetadata = {
    id: string
    path?: string
    previewUrl?: string
    uploadSessionId?: string
}

function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') {
            reject(new Error('IndexedDB is unavailable'))
            return
        }
        const request = indexedDB.open(DB_NAME, DB_VERSION)
        request.onupgradeneeded = () => {
            const db = request.result
            if (!db.objectStoreNames.contains(STORE)) {
                db.createObjectStore(STORE, { keyPath: 'sessionId' })
            }
        }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error ?? new Error('Failed to open composer draft DB'))
    })
}

function toStoredFile(attachment: AttachmentDraftInput): StoredAttachment {
    const file = attachment.file
    return {
        id: attachment.id,
        name: file.name,
        type: file.type,
        lastModified: file.lastModified,
        blob: file,
        path: attachment.path,
        previewUrl: attachment.previewUrl,
        uploadSessionId: attachment.uploadSessionId,
        moveId: attachmentMoves.get(file),
    }
}

function toFile(file: StoredAttachment): File {
    const restored = new File([file.blob], file.name, {
        type: file.type,
        lastModified: file.lastModified,
    })
    // Always retain the stored id so pathless pending picks (failed resume)
    // round-trip without inventing a synthetic id on the next persist pass.
    restoredUploadMetadata.set(restored, {
        id: file.id,
        path: file.path,
        previewUrl: file.previewUrl,
        uploadSessionId: file.uploadSessionId,
    })
    if (file.moveId) attachmentMoves.set(restored, file.moveId)
    return restored
}

function toDraftInput(file: StoredAttachment): AttachmentDraftInput {
    const { id, path, previewUrl, uploadSessionId } = file
    return { id, file: toFile(file), path, previewUrl, uploadSessionId }
}

function draftRecord(sessionId: string, files: StoredAttachment[]): StoredAttachmentDraft {
    return { sessionId, files, updatedAt: Date.now() }
}

export function createAttachmentMoveRollback(): AttachmentMoveRollback {
    return { id: randomId(), movedFileIds: new Set() }
}

async function writeDrafts(write: (store: IDBObjectStore) => void): Promise<void> {
    // No IndexedDB (tests / SSR): cache is already updated by the caller.
    if (typeof indexedDB === 'undefined') return
    const db = await openDb()
    await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE, 'readwrite')
        const store = transaction.objectStore(STORE)
        transaction.oncomplete = () => {
            db.close()
            resolve()
        }
        transaction.onerror = () => {
            db.close()
            reject(transaction.error ?? new Error('Composer draft transaction failed'))
        }
        transaction.onabort = transaction.onerror
        write(store)
    })
}

function putDraft(store: IDBObjectStore, sessionId: string, record: StoredAttachmentDraft | undefined): void {
    if (record) store.put(record)
    else store.delete(sessionId)
}

function pruneDrafts(store: IDBObjectStore, shouldPrune: () => boolean = () => true, keepSessionId?: string): void {
    const all = store.getAll()
    all.onsuccess = () => {
        if (!shouldPrune()) return
        const drafts = (all.result as StoredAttachmentDraft[])
            .filter(draft => draft.files.length)
            .sort((a, b) => b.updatedAt - a.updatedAt)
        for (const stale of drafts.slice(MAX_DRAFTS)) {
            if (stale.sessionId !== keepSessionId) store.delete(stale.sessionId)
        }
    }
}

function queueDraftWrite<T>(sessionIds: readonly string[], write: () => Promise<T>, recovery = false): Promise<T> {
    const previous = awaitPendingWrites(...sessionIds)
    const result = (recovery ? previous.catch(() => {}) : previous).then(write)
    const pending = result.then(() => {})
    for (const id of sessionIds) pendingWrites.set(id, pending)
    void pending.catch(() => {}).finally(() => {
        for (const id of sessionIds) {
            if (pendingWrites.get(id) === pending) pendingWrites.delete(id)
        }
    })
    return result
}

function targetBeforeMove(current: StoredAttachmentDraft | undefined, move: AttachmentMoveRollback): StoredAttachmentDraft | undefined {
    if (!current) return undefined
    if (current.moveId === move.id) return move.savedTarget
    // A later composer save can carry forward files it has yet to display.
    // Only those files still carry the move ID.
    const before = new Map(move.savedTarget?.files.map(file => [file.id, file]))
    const files = current.files.flatMap(file => {
        if (file.moveId !== move.id) return [file]
        const original = before.get(file.id)
        return original ? [original] : []
    })
    return files.length ? { ...current, files } : undefined
}

/** Reverse an already committed handoff without pruning a third session's draft. */
export async function restoreDraftAttachmentMove(
    sourceSessionId: string,
    targetSessionId: string,
    readSourceAttachments: () => readonly AttachmentDraftInput[],
    rollback: AttachmentMoveRollback,
): Promise<readonly AttachmentDraftInput[]> {
    const sessionIds = [targetSessionId, sourceSessionId]
    const previousSource = cache.get(sourceSessionId)
    const previousTarget = cache.get(targetSessionId)
    return queueDraftWrite(sessionIds, async () => {
        const sourceAttachments = readSourceAttachments()
        const source = draftRecord(sourceSessionId, sourceAttachments.map(toStoredFile))
        const cachedTarget = targetBeforeMove(cache.get(targetSessionId), rollback)
        if (cache.get(sourceSessionId) === previousSource) cacheDraft(source)
        const restoredTarget = cachedTarget ?? draftRecord(targetSessionId, [])
        if (cache.get(targetSessionId) === previousTarget) cacheDraft(restoredTarget)
        await writeDrafts(store => {
            const request = store.get(targetSessionId)
            request.onsuccess = () => {
                const current = request.result as StoredAttachmentDraft | undefined
                const target = targetBeforeMove(current, rollback)
                putDraft(store, targetSessionId, target)
                putDraft(store, sourceSessionId, source.files.length ? source : undefined)
                if (cache.get(targetSessionId) === restoredTarget) cacheDraft(target ?? draftRecord(targetSessionId, []))
            }
        })
        return sourceAttachments
    }, true)
}

async function awaitPendingWrites(...sessionIds: string[]): Promise<void> {
    const unique = [...new Set(sessionIds)]
    const results = await Promise.allSettled(unique.map(async (sessionId) => {
        const pending = pendingWrites.get(sessionId)
        // Propagate IndexedDB failures — same-target corrective writes must not
        // look durable when the queued transaction rejected.
        if (pending) await pending
    }))
    for (const result of results) {
        if (result.status === 'rejected') throw result.reason
    }
}

function cacheDraft(record: StoredAttachmentDraft): void {
    const { sessionId } = record
    cache.delete(sessionId)
    cache.set(sessionId, record)
    while (cache.size > MAX_DRAFTS) {
        const oldest = cache.keys().next().value as string | undefined
        if (!oldest) break
        cache.delete(oldest)
    }
}

export async function getDraftAttachments(
    sessionId: string,
    options: { throwOnError?: boolean } = {},
): Promise<File[]> {
    const cached = cache.get(sessionId)
    if (cached) return cached.files.map(toFile)

    try {
        const db = await openDb()
        const record = await new Promise<StoredAttachmentDraft | undefined>((resolve, reject) => {
            const transaction = db.transaction(STORE, 'readonly')
            const request = transaction.objectStore(STORE).get(sessionId)
            transaction.oncomplete = () => {
                db.close()
                resolve(request.result as StoredAttachmentDraft | undefined)
            }
            transaction.onerror = () => {
                db.close()
                reject(transaction.error ?? new Error('Composer draft transaction failed'))
            }
        })
        if (record && !cache.has(sessionId)) cacheDraft(record)
        return (cache.get(sessionId) ?? record)?.files.map(toFile) ?? []
    } catch (error) {
        if (options.throwOnError) throw error
        return []
    }
}

export function saveDraftAttachments(
    sessionId: string,
    attachments: readonly AttachmentDraftInput[],
    options?: { observedIds: ReadonlySet<string> },
): void {
    const storedFiles = attachments.map(toStoredFile)
    const observedIds = options && new Set(options.observedIds)
    const savingIds = new Set(storedFiles.map(file => file.id))
    const merge = (base: StoredAttachmentDraft | undefined) => [
        ...storedFiles,
        ...(base?.files.filter(file => !observedIds?.has(file.id) && !savingIds.has(file.id)) ?? []),
    ]
    // Cache an empty record until the queued delete completes.
    const optimistic = draftRecord(sessionId, observedIds ? merge(cache.get(sessionId)) : storedFiles)
    cacheDraft(optimistic)
    void queueDraftWrite([sessionId], async () => {
        let saved = optimistic
        await writeDrafts(store => {
            const persist = () => {
                putDraft(store, sessionId, saved.files.length ? saved : undefined)
                if (saved.files.length) pruneDrafts(store)
            }
            if (!observedIds) {
                persist()
                return
            }
            // Apply the editor's changes to the record after any queued move.
            // Attachments it has not observed may have arrived during the save.
            const request = store.get(sessionId)
            request.onsuccess = () => {
                saved = { ...optimistic, files: merge(request.result) }
                persist()
            }
        })
        if (cache.get(sessionId) === optimistic) cacheDraft(saved)
    }, true).catch(() => {})
}

/**
 * Atomically put the target draft and delete the source in one IndexedDB
 * transaction (after draining any queued writes). `resolveAttachments` runs
 * only after that drain so a mid-wait remove() is still honored.
 * A guarded move can abort until the transaction's last request completes.
 */
export async function moveDraftAttachments(
    sourceSessionId: string,
    targetSessionId: string,
    resolveAttachments: () => AttachmentDraftInput[],
    canCommit?: () => boolean,
    rollback?: AttachmentMoveRollback,
): Promise<AttachmentDraftInput[]> {
    if (sourceSessionId === targetSessionId) {
        const attachments = resolveAttachments()
        saveDraftAttachments(targetSessionId, attachments)
        await awaitPendingWrites(targetSessionId)
        return attachments
    }

    const moved = await queueDraftWrite([sourceSessionId, targetSessionId], () =>
        moveDraftAttachmentsNow(sourceSessionId, targetSessionId, resolveAttachments, canCommit, rollback))
    if (!rollback) return moved

    // A composer can save during the move. Return the reconciled files so the
    // handoff snapshot and a mounted composer agree with the durable draft.
    await awaitPendingWrites(targetSessionId).catch(() => {})
    return cache.get(targetSessionId)?.files.map(toDraftInput) ?? moved
}

async function moveDraftAttachmentsNow(
    sourceSessionId: string,
    targetSessionId: string,
    resolveAttachments: () => AttachmentDraftInput[],
    canCommit?: () => boolean,
    rollback?: AttachmentMoveRollback,
): Promise<AttachmentDraftInput[]> {
    // Re-sample after the drain — cancellation during awaitPendingWrites must win.
    const attachments = resolveAttachments()
    if (canCommit && !canCommit()) throw new Error('Draft replacement is no longer available')
    const storedFiles = attachments.map(toStoredFile)
    const previousSource = cache.get(sourceSessionId)
    const previousTarget = cache.get(targetSessionId)
    const sourceTombstone = draftRecord(sourceSessionId, [])
    const stagedTarget = draftRecord(targetSessionId, storedFiles)
    let publishedTarget = stagedTarget
    const targetRecord = (current?: StoredAttachmentDraft): StoredAttachmentDraft => {
        let files = storedFiles
        if (rollback) {
            if (current?.moveId !== rollback.id) {
                const saved = targetBeforeMove(current, rollback)
                // Keep a replacement save made during a prior write, including removals.
                if (rollback.committed) {
                    const latest = new Map(saved?.files.map(file => [file.id, file]))
                    for (const file of files) {
                        if (rollback.movedFileIds.has(file.id)) latest.set(file.id, file)
                    }
                    files = [...latest.values()]
                }
                rollback.savedTarget = saved
            }
            const savedIds = new Set(rollback.savedTarget?.files.map(file => file.id))
            // Track both transferred source files and any unsaved target picks
            // introduced by this write. A later explicit save can keep those picks.
            files = files.map(file => rollback.movedFileIds.has(file.id) || !savedIds.has(file.id)
                ? { ...file, moveId: rollback.id } : file)
        }
        return { ...stagedTarget, files, moveId: rollback?.id }
    }

    if (!rollback) cacheDraft(stagedTarget)
    // Tombstone the source immediately so unmount cleanup / remount cannot
    // re-read and re-persist the obsolete session id while the commit runs.
    cacheDraft(sourceTombstone)

    // Environments without IndexedDB (tests / SSR) stay memory-only, matching
    // saveDraftAttachments. Real IDB open/transaction failures must not look durable.
    if (typeof indexedDB === 'undefined') {
        if (rollback) {
            const record = targetRecord(previousTarget)
            rollback.committed = true
            cacheDraft(record)
            return record.files.map(toDraftInput)
        }
        return attachments
    }

    const restoreCaches = () => {
        if (cache.get(sourceSessionId) === sourceTombstone) {
            if (previousSource) cacheDraft(previousSource)
            else cache.delete(sourceSessionId)
        }
        if (cache.get(targetSessionId) === publishedTarget) {
            if (previousTarget) cacheDraft(previousTarget)
            else cache.delete(targetSessionId)
        }
    }

    try {
        const db = await openDb()
        if (canCommit && !canCommit()) {
            db.close()
            throw new Error('Draft replacement is no longer available')
        }
        let record = stagedTarget
        const savedTarget = rollback?.savedTarget
        await new Promise<void>((resolve, reject) => {
            const transaction = db.transaction(STORE, 'readwrite')
            const store = transaction.objectStore(STORE)
            const move = (current?: StoredAttachmentDraft) => {
                // Count the source deletion before applying retention to the target.
                record = targetRecord(current)
                store.delete(sourceSessionId)
                // Keep the move marker when it replaced a saved draft with an empty one.
                putDraft(store, targetSessionId, record.files.length || (rollback && current) ? record : undefined)
                if (!record.files.length && !canCommit) return
                pruneDrafts(store, () => {
                    if (canCommit && !canCommit()) {
                        transaction.abort()
                        return false
                    }
                    if (rollback && cache.get(targetSessionId) === previousTarget) {
                        publishedTarget = record
                        cacheDraft(record)
                    }
                    return true
                }, targetSessionId)
            }
            if (rollback) {
                const previous = store.get(targetSessionId)
                previous.onsuccess = () => move(previous.result)
            } else {
                move()
            }
            transaction.oncomplete = () => {
                db.close()
                resolve()
            }
            transaction.onerror = () => {
                db.close()
                reject(transaction.error ?? new Error('Composer draft move failed'))
            }
            transaction.onabort = transaction.onerror
        }).catch(error => {
            if (rollback) rollback.savedTarget = savedTarget
            throw error
        })
        if (!rollback) return attachments
        rollback.committed = true
        if (cache.get(targetSessionId) === previousTarget) cacheDraft(record)
        return record.files.map(toDraftInput)
    } catch (error) {
        restoreCaches()
        if (canCommit && !canCommit()) throw new Error('Draft replacement is no longer available')
        throw error instanceof Error ? error : new Error('Composer draft move failed')
    }
}

export function clearDraftAttachments(sessionId: string): void {
    saveDraftAttachments(sessionId, [])
}

export function getRestoredUploadMetadata(file: File): RestoredUploadMetadata | undefined {
    return restoredUploadMetadata.get(file)
}
