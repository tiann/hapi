import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useComposerDraft } from '@/hooks/useComposerDraft'
import { getDraftAttachments } from '@/lib/composer-attachment-drafts'
import { setComposerDraftScope } from '@/lib/composerDraftScope'

/**
 * Two Cloudflare Access accounts can share a namespace and open the same
 * session in the same tab. A draft is durable state, so it must not follow the
 * session id alone across an account switch.
 */
describe('composer drafts are partitioned by authenticated identity', () => {
    let frames: Array<() => void>

    beforeEach(() => {
        sessionStorage.clear()
        frames = []
        vi.stubGlobal('indexedDB', undefined)
        vi.stubGlobal('requestAnimationFrame', vi.fn((callback: () => void) => {
            frames.push(callback)
            return frames.length
        }))
        vi.stubGlobal('cancelAnimationFrame', vi.fn())
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    async function flushFrames() {
        const pending = [...frames]
        frames = []
        pending.forEach((callback) => callback())
        await Promise.resolve()
        await Promise.resolve()
    }

    it('does not restore the previous account\'s unsent text into a new account\'s composer', async () => {
        const alice = renderHook(() => useComposerDraft(
            'shared-session', 'alice-only text', [], true, vi.fn(), vi.fn(), 'hub-a:alice',
        ))
        await act(async () => { await flushFrames() })
        alice.unmount()

        const setTextForBob = vi.fn()
        const bob = renderHook(() => useComposerDraft(
            'shared-session', '', [], true, setTextForBob, vi.fn(), 'hub-a:bob',
        ))
        await act(async () => { await flushFrames() })

        expect(setTextForBob).not.toHaveBeenCalledWith('alice-only text')
        bob.unmount()
    })

    it('does not restore the previous account\'s attachment draft into a new account\'s composer', async () => {
        const aliceFile = new File(['alice'], 'alice.txt')
        const alice = renderHook(() => useComposerDraft(
            'shared-attachments', '', [{ id: 'alice-1', file: aliceFile }], true, vi.fn(), vi.fn(), 'hub-a:alice',
        ))
        alice.unmount()

        const addForBob = vi.fn().mockResolvedValue(undefined)
        const bob = renderHook(() => useComposerDraft(
            'shared-attachments', '', [], true, vi.fn(), addForBob, 'hub-a:bob',
        ))
        await act(async () => { await flushFrames() })

        expect(addForBob).not.toHaveBeenCalled()
        bob.unmount()
    })

    it('restores the same account\'s draft after switching back', async () => {
        const alice = renderHook(() => useComposerDraft(
            'return-session', 'still mine', [], true, vi.fn(), vi.fn(), 'hub-a:alice',
        ))
        await act(async () => { await flushFrames() })
        alice.unmount()

        const bob = renderHook(() => useComposerDraft(
            'return-session', '', [], true, vi.fn(), vi.fn(), 'hub-a:bob',
        ))
        await act(async () => { await flushFrames() })
        bob.unmount()

        const setTextAgain = vi.fn()
        const returned = renderHook(() => useComposerDraft(
            'return-session', '', [], true, setTextAgain, vi.fn(), 'hub-a:alice',
        ))
        await act(async () => { await flushFrames() })

        expect(setTextAgain).toHaveBeenCalledWith('still mine')
        returned.unmount()
    })

    it('keeps deferred inactive attachment saves in the originating account when IndexedDB resolves after scope change', async () => {
        const records = new Map<string, unknown>()
        let releaseAliceRead!: () => void
        const aliceReadPaused = new Promise<void>((resolve) => { releaseAliceRead = resolve })
        let pausedOnce = false

        const fakeIndexedDb = {
            open: () => {
                const openReq: Record<string, any> = { result: null }
                queueMicrotask(() => {
                    openReq.result = {
                        objectStoreNames: { contains: () => true },
                        createObjectStore: () => {},
                        close: () => {},
                        transaction: () => {
                            const tx: Record<string, any> = {}
                            tx.objectStore = () => ({
                                get: (key: string) => {
                                    const req: Record<string, any> = { result: undefined }
                                    const finish = () => {
                                        req.result = records.get(key)
                                        req.onsuccess?.()
                                        tx.oncomplete?.()
                                    }
                                    if (!pausedOnce && key.includes('shared-inactive')) {
                                        pausedOnce = true
                                        void aliceReadPaused.then(finish)
                                    } else {
                                        queueMicrotask(finish)
                                    }
                                    return req
                                },
                                put: (record: { sessionId: string }) => {
                                    records.set(record.sessionId, record)
                                    queueMicrotask(() => { tx.oncomplete?.() })
                                    return {}
                                },
                                getAll: () => {
                                    const req: Record<string, any> = { result: [...records.values()] }
                                    queueMicrotask(() => { req.onsuccess?.() })
                                    return req
                                },
                                delete: (key: string) => {
                                    records.delete(key)
                                    queueMicrotask(() => { tx.oncomplete?.() })
                                    return {}
                                }
                            })
                            return tx
                        }
                    }
                    openReq.onsuccess?.()
                })
                return openReq
            }
        }
        vi.stubGlobal('indexedDB', fakeIndexedDb)

        const aliceFile = new File(['alice-secret'], 'alice-secret.txt', { type: 'text/plain' })
        const alice = renderHook(() => useComposerDraft(
            'shared-inactive', 'alice text', [{ id: 'alice-att-1', file: aliceFile }], false, vi.fn(), vi.fn(), 'hub-a:alice',
        ))
        // Unmounting queues persistInactiveComposerAttachments, which pauses on its IndexedDB read.
        alice.unmount()

        // App switches the global scope to Bob before Alice's IndexedDB read resolves.
        setComposerDraftScope('hub-a:bob')
        releaseAliceRead()
        await new Promise((resolve) => setTimeout(resolve, 20))

        // Bob's partition must not receive Alice's file; Alice's partition must hold it.
        setComposerDraftScope('hub-a:bob')
        expect(await getDraftAttachments('shared-inactive')).toEqual([])
        setComposerDraftScope('hub-a:alice')
        const aliceStored = await getDraftAttachments('shared-inactive')
        expect(aliceStored.map((f) => f.name)).toEqual(['alice-secret.txt'])
    })
})
