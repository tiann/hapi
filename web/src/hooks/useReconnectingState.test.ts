import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RECONNECTING_BANNER_DELAY_MS, useReconnectingState } from './useReconnectingState'

describe('useReconnectingState', () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('starts out connected', () => {
        const { result } = renderHook(() => useReconnectingState())

        expect(result.current.isReconnecting).toBe(false)
        expect(result.current.reason).toBeNull()
    })

    it('stays quiet while the browser silently reconnects', () => {
        // EventSource fires onerror while it retries on its own, typically
        // recovering within a few seconds. Flashing a full-width banner for
        // that reads as "the network is broken" when nothing was lost.
        const { result } = renderHook(() => useReconnectingState())

        act(() => result.current.reportDisconnect('error'))
        expect(result.current.isReconnecting).toBe(false)

        act(() => {
            vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS - 1)
        })
        expect(result.current.isReconnecting).toBe(false)

        act(() => result.current.reportConnect())
        act(() => {
            vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS)
        })
        expect(result.current.isReconnecting).toBe(false)
    })

    it('surfaces the banner once the outage outlasts the grace period', () => {
        const { result } = renderHook(() => useReconnectingState())

        act(() => result.current.reportDisconnect('heartbeat-timeout'))
        act(() => {
            vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS)
        })

        expect(result.current.isReconnecting).toBe(true)
        expect(result.current.reason).toBe('heartbeat-timeout')
    })

    it('keeps the first reason when further disconnects arrive', () => {
        const { result } = renderHook(() => useReconnectingState())

        act(() => result.current.reportDisconnect('error'))
        act(() => result.current.reportDisconnect('closed'))
        act(() => {
            vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS)
        })

        expect(result.current.isReconnecting).toBe(true)
        expect(result.current.reason).toBe('error')
    })

    it('clears the banner as soon as the stream comes back', () => {
        const { result } = renderHook(() => useReconnectingState())

        act(() => result.current.reportDisconnect('error'))
        act(() => {
            vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS)
        })
        expect(result.current.isReconnecting).toBe(true)

        act(() => result.current.reportConnect())
        expect(result.current.isReconnecting).toBe(false)
        expect(result.current.reason).toBeNull()
    })

    it('shows the banner two seconds after a drop, and not six', () => {
        const { result } = renderHook(() => useReconnectingState())

        act(() => result.current.reportDisconnect('transport-error'))
        act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS - 1) })
        expect(result.current.isReconnecting).toBe(false)
        act(() => { vi.advanceTimersByTime(1) })
        expect(result.current.isReconnecting).toBe(true)
        expect(RECONNECTING_BANNER_DELAY_MS).toBe(2_000)
    })

    it('does not count the time a page is hidden towards the banner, so a stream the hub ended meanwhile is not announced on waking', () => {
        // A page hidden for ten seconds has its held stream ended by the hub: the drop is reported while
        // the page is hidden, and the stream is back within moments of the page being visible.
        const { result } = renderHook(() => useReconnectingState())
        const setHidden = (hidden: boolean) => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
            document.dispatchEvent(new Event('visibilitychange'))
        }
        try {
            setHidden(true)
            act(() => result.current.reportDisconnect('transport-error'))
            act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS * 10) })
            expect(result.current.isReconnecting).toBe(false)

            // Visible: the stream is still down, and the wait starts now.
            setHidden(false)
            act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS - 1) })
            expect(result.current.isReconnecting).toBe(false)
            act(() => { vi.advanceTimersByTime(1) })
            expect(result.current.isReconnecting).toBe(true)
            expect(result.current.reason).toBe('transport-error')
        } finally {
            setHidden(false)
        }
    })

    it('does not show the banner on waking when the stream came back while the page was hidden', () => {
        const { result } = renderHook(() => useReconnectingState())
        const setHidden = (hidden: boolean) => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
            document.dispatchEvent(new Event('visibilitychange'))
        }
        try {
            setHidden(true)
            act(() => result.current.reportDisconnect('transport-error'))
            act(() => result.current.reportConnect())
            setHidden(false)
            act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS * 2) })
            expect(result.current.isReconnecting).toBe(false)
        } finally {
            setHidden(false)
        }
    })

    it('stops the wait of a drop while the page is hidden and starts it afresh once the page is visible', () => {
        const { result } = renderHook(() => useReconnectingState())
        const setHidden = (hidden: boolean) => {
            Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
            document.dispatchEvent(new Event('visibilitychange'))
        }
        try {
            act(() => result.current.reportDisconnect('error'))
            act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS - 500) })
            setHidden(true)
            act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS * 5) })
            expect(result.current.isReconnecting).toBe(false)

            setHidden(false)
            act(() => { vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS - 1) })
            expect(result.current.isReconnecting).toBe(false)
            act(() => { vi.advanceTimersByTime(1) })
            expect(result.current.isReconnecting).toBe(true)
        } finally {
            setHidden(false)
        }
    })

    it('drops a pending banner when the hook unmounts', () => {
        const { result, unmount } = renderHook(() => useReconnectingState())

        act(() => result.current.reportDisconnect('error'))
        unmount()

        expect(() => {
            vi.advanceTimersByTime(RECONNECTING_BANNER_DELAY_MS)
        }).not.toThrow()
    })
})
