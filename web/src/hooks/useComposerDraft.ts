import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getDraft, markDraftEdited, saveDraft } from '@/lib/composer-drafts'
import {
    getDraftAttachments,
    getRestoredUploadMetadata,
    isUnchangedRestoredAttachment,
    saveDraftAttachments,
    type AttachmentDraftEdit,
    type AttachmentDraftInput,
} from '@/lib/composer-attachment-drafts'
import { persistInactiveComposerAttachments, composerDraftWasHandedOff, transferComposerDraft } from '@/lib/composer-draft-transfer'

const liveComposers = new Map<string, {
    getText: () => string
    setText: (text: string) => void
    readAttachmentEdit: () => AttachmentDraftEdit | undefined
    restoreMissingAttachments: (files: File[]) => Promise<boolean>
}>()

export function getLiveComposerDraft(sessionId: string) {
    return liveComposers.get(sessionId)
}

export async function transferReopenDraft(sourceId: string, targetId: string, canCommit?: () => boolean): Promise<void> {
    try {
        await transferComposerDraft(sourceId, targetId, [], {
            preserveTargetAttachments: true,
            canCommit,
            readSourceAttachmentEdit: () => getLiveComposerDraft(sourceId)?.readAttachmentEdit(),
            readTargetAttachmentEdit: () => getLiveComposerDraft(targetId)?.readAttachmentEdit(),
            // Sample at commit time. The replacement may already have a live composer.
            textOverride: source => {
                const target = getLiveComposerDraft(targetId)?.getText() ?? getDraft(targetId)
                if (!source || source === target) return target
                return target ? `${target}\n\n${source}` : source
            },
        })
    } finally {
        const composer = getLiveComposerDraft(targetId)
        if (composer && (!canCommit || canCommit())) {
            composer.setText(getDraft(targetId))
            // Hydration and uploads belong to the composer after the draft is accepted.
            void getDraftAttachments(targetId).then(files => {
                if (getLiveComposerDraft(targetId) === composer && (!canCommit || canCommit())) {
                    return composer.restoreMissingAttachments(files)
                }
                return false
            }).catch(error => {
                console.warn('[composer-draft] attachment restoration failed after reopen', error)
            })
        }
    }
}

export type ComposerDraftHydration = {
    /** Session represented by this status; prevents a previous session's ready state leaking across a key change. */
    sessionId: string | undefined
    complete: boolean
    /** True when this hydration found and applied a persisted text or attachment draft. */
    restoredAny: boolean
    /** True when IndexedDB still holds attachment blobs (even if not restored into the adapter). */
    hasStoredAttachments: boolean
}

/**
 * Manages draft save/restore lifecycle for a composer.
 *
 * - On mount: restores saved draft via `setText` (deferred by one animation frame)
 * - On mount: restores saved attachment files through the composer adapter
 * - On unmount, and whenever the page is hidden: saves current text and
 *   attachment files as a draft. The page-hidden save matters separately from
 *   unmount — an in-app remount (switching sessions) reliably runs React's
 *   cleanup, but a real top-level page navigation (e.g. an installed PWA's
 *   own out-of-scope-link overlay closing) does not guarantee cleanup runs
 *   before the state is gone (hapi#1882).
 * - The `draftReady` guard prevents saving before the initial restore completes,
 *   avoiding the case where the runtime's empty initial text overwrites a real draft.
 *
 * The returned status is deliberately session-keyed. Consumers that must not
 * overwrite persisted drafts (for example failed-send recovery after a keyed
 * remount) can wait until `complete` and then respect `restoredAny`.
 */
export function useComposerDraft(
    sessionId: string | undefined,
    composerText: string,
    attachments: readonly AttachmentDraftInput[],
    canRestoreAttachments: boolean,
    setText: (text: string) => void,
    addAttachment: (file: File) => Promise<void>,
): ComposerDraftHydration {
    const textRevisionRef = useRef({ sessionId, text: composerText })
    const composerTextRef = useRef(composerText)
    composerTextRef.current = composerText
    const setTextRef = useRef(setText)
    setTextRef.current = setText
    const addAttachmentRef = useRef(addAttachment)
    addAttachmentRef.current = addAttachment
    const attachmentsRef = useRef(attachments)
    attachmentsRef.current = attachments
    // A stored file can be durable before the adapter has published it in the composer.
    const pendingAttachmentsRef = useRef(new Map<string, AttachmentDraftInput>())
    const observedAttachmentIds = useMemo(() => new Set<string>(), [sessionId])
    useLayoutEffect(() => {
        for (const attachment of attachments) {
            observedAttachmentIds.add(attachment.id)
            pendingAttachmentsRef.current.delete(attachment.id)
        }
    }, [attachments, observedAttachmentIds])
    useEffect(() => {
        if (!sessionId) return
        const composer = {
            getText: () => draftReadyRef.current ? composerTextRef.current : (composerTextRef.current || getDraft(sessionId)),
            setText: (text: string) => {
                composerTextRef.current = text
                setTextRef.current(text)
            },
            readAttachmentEdit: () => {
                if (!canRestoreAttachments) return undefined
                // Observed files may have been removed. Restored files that
                // are still unchanged are not edits to another tab's draft.
                const present = new Set(attachmentsRef.current.map(file => file.id))
                return {
                    attachments: attachmentsRef.current.filter(file => !isUnchangedRestoredAttachment(file)),
                    removedIds: new Set([...observedAttachmentIds].filter(id => !present.has(id))),
                }
            },
            restoreMissingAttachments: async (files: File[]) => {
                if (!canRestoreAttachments) {
                    if (files.length > 0) {
                        setHydration(current => current.sessionId === sessionId
                            ? { ...current, hasStoredAttachments: true }
                            : current)
                    }
                    return false
                }
                const visibleIds = new Set(attachmentsRef.current.map(attachment => attachment.id))
                const pending = pendingAttachmentsRef.current
                const missing = files.filter(file => {
                    const metadata = getRestoredUploadMetadata(file)
                    if (!metadata) return true
                    if (visibleIds.has(metadata.id) || pending.has(metadata.id)) return false
                    pending.set(metadata.id, { ...metadata, file })
                    return true
                })
                let restored = false
                for (const file of missing) {
                    if (liveComposers.get(sessionId) !== composer) break
                    try {
                        await addAttachmentRef.current(file)
                        restored = true
                    } catch {
                        // Keep a failed upload in the draft for the next mount.
                    }
                }
                return restored
            },
        }
        liveComposers.set(sessionId, composer)
        return () => {
            if (liveComposers.get(sessionId) === composer) liveComposers.delete(sessionId)
        }
    }, [sessionId, canRestoreAttachments, observedAttachmentIds])

    const draftReadyRef = useRef(false)
    const attachmentsReadyRef = useRef(false)
    const [hydration, setHydration] = useState<ComposerDraftHydration>(() => ({
        sessionId,
        complete: sessionId === undefined,
        restoredAny: false,
        hasStoredAttachments: false,
    }))

    useEffect(() => {
        if (!sessionId) {
            setHydration({
                sessionId: undefined,
                complete: true,
                restoredAny: false,
                hasStoredAttachments: false,
            })
            return
        }

        draftReadyRef.current = false
        attachmentsReadyRef.current = false
        setHydration({
            sessionId,
            complete: false,
            restoredAny: false,
            hasStoredAttachments: false,
        })

        let disposed = false
        const frame = requestAnimationFrame(() => {
            const draft = getDraft(sessionId)
            const restoreText = Boolean(draft && !composerTextRef.current)
            if (restoreText) {
                // Mark before the external composer store gets its render so a
                // consumer never mistakes this persisted replacement for empty.
                setHydration({
                    sessionId,
                    complete: false,
                    restoredAny: true,
                    hasStoredAttachments: false,
                })
                textRevisionRef.current = { sessionId, text: draft }
                composerTextRef.current = draft!
                setText(draft!)
            }
            draftReadyRef.current = true

            if (!canRestoreAttachments) {
                // Peek at stored blobs without restoring them into the inactive
                // adapter so schedule/exclusion UI still knows they exist.
                void getDraftAttachments(sessionId).then((files) => {
                    if (disposed) return
                    setHydration(current => ({
                        sessionId,
                        complete: true,
                        restoredAny: restoreText,
                        hasStoredAttachments: current.hasStoredAttachments || files.length > 0,
                    }))
                }).catch(() => {
                    if (disposed) return
                    setHydration(current => ({ ...current, complete: true, restoredAny: restoreText }))
                })
                return
            }

            void getDraftAttachments(sessionId).then(async (files) => {
                // The promise belongs to this session's effect. A later keyed
                // session can already be hydrating when it settles, so never
                // publish old status or rehydrate old files after disposal.
                if (disposed) return
                // Text is already known to be restored; attachment presence by
                // itself is not. An upload can fail, so only successful adds
                // contribute to restoredAny in the final completion update.
                setHydration((current) => current.sessionId === sessionId
                    ? {
                        sessionId,
                        complete: false,
                        restoredAny: restoreText || current.restoredAny,
                        hasStoredAttachments: files.length > 0,
                    }
                    : current)
                const restoredAttachment = await getLiveComposerDraft(sessionId)?.restoreMissingAttachments(files)
                return { restoredAttachment, hasStoredAttachments: files.length > 0 }
            }).catch(() => {
                // Attachment draft read is best effort.
                return { restoredAttachment: false, hasStoredAttachments: false }
            }).then((result) => {
                if (!disposed) {
                    attachmentsReadyRef.current = true
                    setHydration((current) => current.sessionId === sessionId
                        ? {
                            ...current,
                            complete: true,
                            restoredAny: current.restoredAny || Boolean(result?.restoredAttachment),
                            hasStoredAttachments: Boolean(result?.hasStoredAttachments),
                        }
                        : current)
                }
            })
        })

        // Cross-session resume already moved this draft; do not recreate the
        // obsolete source id after the route change unmounts the composer.
        const persistNow = () => {
            if (composerDraftWasHandedOff(sessionId)) return
            if (draftReadyRef.current) {
                saveDraft(sessionId, composerTextRef.current)
            }
            if (canRestoreAttachments) {
                const visible = attachmentsRef.current
                const visibleIds = new Set(visible.map(attachment => attachment.id))
                const pending = [...pendingAttachmentsRef.current.values()].filter(attachment => !visibleIds.has(attachment.id))
                if (visible.length || pending.length || attachmentsReadyRef.current) {
                    saveDraftAttachments(sessionId, [...visible, ...pending], { observedIds: observedAttachmentIds })
                }
            } else if (attachmentsRef.current.length > 0) {
                // Merge visible pending picks into IndexedDB; do not replace the
                // hidden stored list with only the incomplete visible set.
                void persistInactiveComposerAttachments(
                    sessionId,
                    composerTextRef.current,
                    attachmentsRef.current,
                ).catch((error) => {
                    console.warn('[composer-draft] inactive persistence failed', error)
                })
            }
        }

        // A real top-level page navigation (see the doc comment above) doesn't
        // guarantee this effect's own cleanup runs before the state is gone —
        // save proactively whenever the page is hidden, not only on unmount.
        const handleVisibilityChange = () => {
            if (document.visibilityState === 'hidden') {
                persistNow()
            }
        }
        document.addEventListener('visibilitychange', handleVisibilityChange)

        return () => {
            disposed = true
            cancelAnimationFrame(frame)
            document.removeEventListener('visibilitychange', handleVisibilityChange)
            persistNow()
            pendingAttachmentsRef.current.clear()
            draftReadyRef.current = false
            attachmentsReadyRef.current = false
        }
    }, [sessionId, canRestoreAttachments]) // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        const previous = textRevisionRef.current
        if (sessionId && previous.sessionId === sessionId && previous.text !== composerText) {
            markDraftEdited(sessionId)
        }
        textRevisionRef.current = { sessionId, text: composerText }
    }, [sessionId, composerText])

    return hydration
}
