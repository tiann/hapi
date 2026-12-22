import { act, render, renderHook } from '@testing-library/react'
import { createElement, memo } from 'react'
import { HappyChatProvider, type HappyChatContextValue } from '@/components/AssistantChat/context'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getInitialCodeWrap, useCodeWrap, useCodeWrapToggle } from '@/hooks/useCodeWrap'

const STORAGE_KEY = 'hapi-code-wrap'

describe('useCodeWrap helpers', () => {
    beforeEach(() => {
        window.localStorage.clear()
    })

    it('defaults to off when nothing is stored', () => {
        expect(getInitialCodeWrap()).toBe(false)
    })

    it('reads a stored "1" as on', () => {
        window.localStorage.setItem(STORAGE_KEY, '1')

        expect(getInitialCodeWrap()).toBe(true)
    })

    it('treats any non-"1" stored value as off', () => {
        window.localStorage.setItem(STORAGE_KEY, 'garbage')

        expect(getInitialCodeWrap()).toBe(false)
    })
})

describe('useCodeWrap', () => {
    beforeEach(() => {
        window.localStorage.clear()
    })

    it('starts off by default', () => {
        const { result } = renderHook(() => useCodeWrap())

        expect(result.current.codeWrap).toBe(false)
    })

    it('turning on writes "1" to localStorage and updates state', () => {
        const { result } = renderHook(() => useCodeWrap())

        act(() => {
            result.current.setCodeWrap(true)
        })

        expect(result.current.codeWrap).toBe(true)
        expect(window.localStorage.getItem(STORAGE_KEY)).toBe('1')
    })

    it('turning off removes the localStorage key and updates state', () => {
        window.localStorage.setItem(STORAGE_KEY, '1')
        const { result } = renderHook(() => useCodeWrap())
        expect(result.current.codeWrap).toBe(true)

        act(() => {
            result.current.setCodeWrap(false)
        })

        expect(result.current.codeWrap).toBe(false)
        expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull()
    })

    it('syncs across instances via the storage event', () => {
        const { result } = renderHook(() => useCodeWrap())
        expect(result.current.codeWrap).toBe(false)

        act(() => {
            window.localStorage.setItem(STORAGE_KEY, '1')
            window.dispatchEvent(new StorageEvent('storage', {
                key: STORAGE_KEY,
                newValue: '1',
            }))
        })

        expect(result.current.codeWrap).toBe(true)
    })

    it('ignores storage events for unrelated keys', () => {
        const { result } = renderHook(() => useCodeWrap())

        act(() => {
            window.dispatchEvent(new StorageEvent('storage', {
                key: 'hapi-some-other-key',
                newValue: '1',
            }))
        })

        expect(result.current.codeWrap).toBe(false)
    })

    it('syncs across multiple hook instances in the same tab (e.g. two CodeBlocks)', () => {
        // Same-tab localStorage writes do NOT fire a `storage` event in the
        // same document (the spec only fires it in *other* browsing
        // contexts), so this instance must learn about the toggle through
        // an in-memory channel, not just the storage listener.
        const a = renderHook(() => useCodeWrap())
        const b = renderHook(() => useCodeWrap())

        act(() => {
            a.result.current.setCodeWrap(true)
        })

        expect(a.result.current.codeWrap).toBe(true)
        expect(b.result.current.codeWrap).toBe(true)

        act(() => {
            b.result.current.setCodeWrap(false)
        })

        expect(a.result.current.codeWrap).toBe(false)
        expect(b.result.current.codeWrap).toBe(false)
    })
})

it('does not rerender a memoized wrap consumer when unrelated chat context changes', () => {
    const onRender = vi.fn()
    const onRenderControl = vi.fn()
    const WrapReader = memo(function WrapReader() {
        const { codeWrap } = useCodeWrap()
        onRender(codeWrap)
        return null
    })
    const WrapControl = memo(function WrapControl() {
        const { codeWrap } = useCodeWrapToggle()
        onRenderControl(codeWrap)
        return null
    })
    const codeWrapScroll = { isFollowingTail: () => false, onReflow: vi.fn() }
    const value: HappyChatContextValue = {
        api: {} as HappyChatContextValue['api'],
        sessionId: 'fixture',
        metadata: null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: vi.fn(),
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded'
    }
    const tree = (nextValue: HappyChatContextValue) => createElement(
        HappyChatProvider, {
            value: nextValue,
            codeWrapScroll,
            children: [createElement(WrapReader, { key: 'reader' }), createElement(WrapControl, { key: 'control' })]
        }
    )
    const { rerender } = render(tree(value))
    expect(onRender).toHaveBeenCalledTimes(1)
    expect(onRenderControl).toHaveBeenCalledTimes(1)
    rerender(tree({ ...value, isSyncingTail: true }))
    expect(onRender).toHaveBeenCalledTimes(1)
    expect(onRenderControl).toHaveBeenCalledTimes(1)
})