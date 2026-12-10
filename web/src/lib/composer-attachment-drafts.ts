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
    pendingRetention?: { moveId: string; expiresAt: number }
}

export type AttachmentMoveRollback = {
    id: string
    savedTarget?: StoredAttachmentDraft
    savedSource?: StoredAttachmentDraft
    reconcileSource?: boolean
    movedFileIds: ReadonlySet<string>
    targetEdit?: AttachmentDraftEdit
}

const cache = new Map<string, StoredAttachmentDraft>()
const restoredUploadMetadata = new WeakMap<File, RestoredUploadMetadata>()
const restoredAttachmentSessions = new WeakMap<File, string>()
const attachmentMoves = new WeakMap<File, string>()
const pendingWrites = new Map<string, Promise<void>>()
// Recover the normal cap on later saves if a tab closes before settling its move.
const PROVISIONAL_RETENTION_MS = 60_000

export type AttachmentDraftInput = {
    id: string
    file: File
    path?: string
    previewUrl?: string
    uploadSessionId?: string
}

export type AttachmentDraftEdit = {
    attachments: readonly AttachmentDraftInput[]
    removedIds: ReadonlySet<string>
}

export type RestoredUploadMetadata = {
    id: string
    path?: string
    previewUrl?: string
    uploadSessionId?: string
}

export function isUnchangedRestoredAttachment(attachment: AttachmentDraftInput): boolean {
    const restored = getRestoredUploadMetadata(attachment.file)
    return restored?.id === attachment.id && restored.path === attachment.path
        && restored.previewUrl === attachment.previewUrl && restored.uploadSessionId === attachment.uploadSessionId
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

function toFile(file: StoredAttachment, sessionId: string): File {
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
    restoredAttachmentSessions.set(restored, sessionId)
    if (file.moveId) attachmentMoves.set(restored, file.moveId)
    return restored
}

function toDraftInput(file: StoredAttachment, sessionId: string): AttachmentDraftInput {
    const { id, path, previewUrl, uploadSessionId } = file
    return { id, file: toFile(file, sessionId), path, previewUrl, uploadSessionId }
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

function pruneDrafts(store: IDBObjectStore, keepSessionId?: string): void {
    const all = store.getAll()
    all.onsuccess = () => {
        const now = Date.now()
        const drafts = (all.result as StoredAttachmentDraft[])
            .filter(draft => draft.files.length && (!draft.pendingRetention || draft.pendingRetention.expiresAt <= now))
        const kept = drafts.find(draft => draft.sessionId === keepSessionId)
        const remaining = drafts.filter(draft => draft !== kept).sort((a, b) => b.updatedAt - a.updatedAt)
        for (const stale of remaining.slice(MAX_DRAFTS - Number(Boolean(kept)))) store.delete(stale.sessionId)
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
    const pendingRetention = current.pendingRetention?.moveId === move.id ? undefined : current.pendingRetention
    return files.length ? { ...current, files, pendingRetention } : undefined
}

/** Apply retention after the handoff passes its final guard. */
export async function finalizeDraftAttachmentMove(targetSessionId: string, rollback: AttachmentMoveRollback): Promise<void> {
    await queueDraftWrite([targetSessionId], () => writeDrafts(store => {
        const request = store.get(targetSessionId)
        request.onsuccess = () => {
            const target = request.result as StoredAttachmentDraft | undefined
            if (target?.pendingRetention?.moveId === rollback.id) store.put({ ...target, pendingRetention: undefined })
            pruneDrafts(store, targetSessionId)
        }
    }), true)
}

function sourceBeforeMove(current: StoredAttachmentDraft | undefined, saved: StoredAttachmentDraft | undefined): StoredAttachmentDraft | undefined {
    // The original row may already have been deleted by an earlier write in this handoff.
    if (!current || !saved) return current ?? saved
    const files = new Map(saved.files.map(file => [file.id, file]))
    for (const file of current.files) files.set(file.id, file)
    return { ...current, files: [...files.values()] }
}

function readDraftPair(
    store: IDBObjectStore, sourceId: string, targetId: string,
    read: (source: StoredAttachmentDraft | undefined, target: StoredAttachmentDraft | undefined) => void,
): void {
    const source = store.get(sourceId)
    const target = store.get(targetId)
    target.onsuccess = () => read(source.result, target.result)
}

/** Reverse an already committed handoff without pruning a third session's draft. */
export async function restoreDraftAttachmentMove(
    sourceSessionId: string,
    targetSessionId: string,
    readSourceAttachments: (stored?: readonly AttachmentDraftInput[]) => readonly AttachmentDraftInput[],
    rollback: AttachmentMoveRollback,
): Promise<readonly AttachmentDraftInput[]> {
    const sessionIds = [targetSessionId, sourceSessionId]
    const previousSource = cache.get(sourceSessionId)
    const previousTarget = cache.get(targetSessionId)
    return queueDraftWrite(sessionIds, async () => {
        const resolveSource = (current: StoredAttachmentDraft | undefined) => {
            if (!rollback.reconcileSource) return readSourceAttachments()
            const source = sourceBeforeMove(current, rollback.savedSource)
            return readSourceAttachments(source?.files.map(file => toDraftInput(file, sourceSessionId)) ?? [])
        }
        let sourceAttachments = resolveSource(cache.get(sourceSessionId))
        const restoredSource = draftRecord(sourceSessionId, sourceAttachments.map(toStoredFile))
        const restoredTarget = targetBeforeMove(cache.get(targetSessionId), rollback) ?? draftRecord(targetSessionId, [])
        if (cache.get(sourceSessionId) === previousSource) cacheDraft(restoredSource)
        if (cache.get(targetSessionId) === previousTarget) cacheDraft(restoredTarget)
        await writeDrafts(store => {
            readDraftPair(store, sourceSessionId, targetSessionId, (source, currentTarget) => {
                sourceAttachments = resolveSource(source)
                const recovered = draftRecord(sourceSessionId, sourceAttachments.map(toStoredFile))
                const target = targetBeforeMove(currentTarget, rollback)
                putDraft(store, targetSessionId, target)
                putDraft(store, sourceSessionId, recovered.files.length ? recovered : undefined)
                if (cache.get(sourceSessionId) === restoredSource) cacheDraft(recovered)
                if (cache.get(targetSessionId) === restoredTarget) cacheDraft(target ?? draftRecord(targetSessionId, []))
            })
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
    if (cached) return cached.files.map(file => toFile(file, sessionId))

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
        return (cache.get(sessionId) ?? record)?.files.map(file => toFile(file, sessionId)) ?? []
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
    const restoredIds = new Set(options ? attachments.filter(file =>
        restoredAttachmentSessions.get(file.file) === sessionId && isUnchangedRestoredAttachment(file)).map(file => file.id) : [])
    const merge = (base: StoredAttachmentDraft | undefined) => {
        const current = base?.files ?? []
        const byId = new Map(current.map(file => [file.id, file]))
        const visible = storedFiles.flatMap(file => {
            if (!restoredIds.has(file.id)) return [file]
            // A composer may still display a restored file removed in another tab.
            const latest = byId.get(file.id)
            return latest ? [latest] : []
        })
        return [...visible, ...current.filter(file => !observedIds?.has(file.id) && !savingIds.has(file.id))]
    }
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
            // Carry its retention marker forward until the handoff settles.
            const request = store.get(sessionId)
            request.onsuccess = () => {
                const current = request.result as StoredAttachmentDraft | undefined
                saved = { ...optimistic, files: merge(current), pendingRetention: current?.pendingRetention }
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
    resolveAttachments: (stored?: readonly AttachmentDraftInput[]) => AttachmentDraftInput[],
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
    return cache.get(targetSessionId)?.files.map(file => toDraftInput(file, targetSessionId)) ?? moved
}

async function moveDraftAttachmentsNow(
    sourceSessionId: string,
    targetSessionId: string,
    resolveAttachments: (stored?: readonly AttachmentDraftInput[]) => AttachmentDraftInput[],
    canCommit?: () => boolean,
    rollback?: AttachmentMoveRollback,
): Promise<AttachmentDraftInput[]> {
    // Re-sample after the drain — cancellation during awaitPendingWrites must win.
    const attachments = rollback?.reconcileSource ? [] : resolveAttachments()
    if (canCommit && !canCommit()) throw new Error('Draft replacement is no longer available')
    const storedFiles = attachments.map(toStoredFile)
    const previousSource = cache.get(sourceSessionId)
    const previousTarget = cache.get(targetSessionId)
    const sourceTombstone = draftRecord(sourceSessionId, [])
    const stagedTarget = draftRecord(targetSessionId, storedFiles)
    let publishedTarget = stagedTarget
    let sourceAtMove = rollback?.savedSource
    const targetRecord = (current?: StoredAttachmentDraft, source?: StoredAttachmentDraft): StoredAttachmentDraft => {
        const reconciled = rollback?.reconcileSource
            ? resolveAttachments(source?.files.map(file => toDraftInput(file, sourceSessionId)) ?? []) : attachments
        let files = rollback?.reconcileSource ? reconciled.map(toStoredFile) : storedFiles
        if (rollback) {
            const saved = targetBeforeMove(current, rollback)
            const edit = rollback.targetEdit
            if (edit) {
                // A cached target snapshot can predate a save in another tab.
                // Reapply only local edits to the durable target in this transaction.
                const latest = new Map(saved?.files.map(file => [file.id, file]))
                for (const id of edit.removedIds) latest.delete(id)
                for (const file of edit.attachments.map(toStoredFile)) latest.set(file.id, file)
                for (const file of files) latest.set(file.id, file)
                files = [...latest.values()]
            }
            rollback.savedTarget = saved
            const savedIds = new Set(saved?.files.map(file => file.id))
            const editedIds = new Set(edit?.attachments.map(file => file.id))
            // Track both transferred source files and any unsaved target picks
            // introduced by this write. A later explicit save can keep those picks.
            files = files.map(file => rollback.movedFileIds.has(file.id) || editedIds.has(file.id) || !savedIds.has(file.id)
                ? { ...file, moveId: rollback.id } : file)
        }
        // An extra row created by a provisional move must not count toward
        // retention, including when another tab saves a draft before rollback.
        const pendingRetention = rollback && files.length && (current?.pendingRetention?.moveId === rollback.id
            || (!current?.files.length && !source?.files.length))
            ? { moveId: rollback.id, expiresAt: Date.now() + PROVISIONAL_RETENTION_MS }
            : undefined
        return { ...stagedTarget, files, moveId: rollback?.id, pendingRetention }
    }

    if (!rollback) cacheDraft(stagedTarget)
    // Tombstone the source immediately so unmount cleanup / remount cannot
    // re-read and re-persist the obsolete session id while the commit runs.
    cacheDraft(sourceTombstone)

    // Environments without IndexedDB (tests / SSR) stay memory-only, matching
    // saveDraftAttachments. Real IDB open/transaction failures must not look durable.
    if (typeof indexedDB === 'undefined') {
        if (rollback) {
            const source = sourceBeforeMove(previousSource, sourceAtMove)
            const record = targetRecord(previousTarget, source)
            if (rollback.reconcileSource) rollback.savedSource = source
            cacheDraft(record)
            return record.files.map(file => toDraftInput(file, targetSessionId))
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
            const move = (current?: StoredAttachmentDraft, source?: StoredAttachmentDraft) => {
                record = targetRecord(current, source)
                // Keep the move marker when it replaced a saved draft with an empty one.
                putDraft(store, targetSessionId, record.files.length || (rollback && current) ? record : undefined)
                const deletedSource = store.delete(sourceSessionId)
                if (!canCommit) {
                    if (record.files.length) pruneDrafts(store, targetSessionId)
                    return
                }
                // Keep the final guard in the transaction without pruning yet.
                deletedSource.onsuccess = () => {
                    if (!canCommit()) {
                        transaction.abort()
                        return
                    }
                    if (rollback && cache.get(targetSessionId) === previousTarget) {
                        publishedTarget = record
                        cacheDraft(record)
                    }
                }
            }
            if (rollback?.reconcileSource) {
                readDraftPair(store, sourceSessionId, targetSessionId, (source, target) => {
                    sourceAtMove = sourceBeforeMove(source, sourceAtMove)
                    move(target, sourceAtMove)
                })
            } else if (rollback) {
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
        if (rollback.reconcileSource) rollback.savedSource = sourceAtMove
        if (cache.get(targetSessionId) === previousTarget) cacheDraft(record)
        return record.files.map(file => toDraftInput(file, targetSessionId))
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
