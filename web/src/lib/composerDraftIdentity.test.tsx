import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useComposerDraft } from '@/hooks/useComposerDraft'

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
})
