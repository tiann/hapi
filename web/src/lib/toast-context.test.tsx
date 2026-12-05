import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { ToastProvider, useToast } from './toast-context'

const wrap = ({ children }: { children: ReactNode }) => <ToastProvider>{children}</ToastProvider>

// A notice that changes as it goes (a stop of a session) is one toast under one name, not a line of them.
describe('a named toast', () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it('takes the place of the one under that name, and its time starts over', async () => {
        vi.useFakeTimers()
        const { result } = renderHook(() => useToast(), { wrapper: wrap })
        const base = { body: '', sessionId: '', url: '' }
        act(() => { result.current.addToast({ ...base, key: 'stop:1', title: 'Stopping', durationMs: null }) })
        act(() => { result.current.addToast({ ...base, key: 'stop:1', title: 'Stopped', durationMs: 1_000 }) })
        expect(result.current.toasts).toHaveLength(1)
        expect(result.current.toasts[0]).toMatchObject({ title: 'Stopped' })

        // Another toast elsewhere does not touch it
        act(() => { result.current.addToast({ ...base, title: 'Unrelated', durationMs: 50 }) })
        expect(result.current.toasts.map((toast) => toast.title)).toEqual(['Stopped', 'Unrelated'])
        act(() => { vi.advanceTimersByTime(999) })
        expect(result.current.toasts.map((toast) => toast.title)).toEqual(['Stopped'])
        act(() => { vi.advanceTimersByTime(1) })
        expect(result.current.toasts).toEqual([])
    })

    it('stays until it is closed when it is given no time', () => {
        vi.useFakeTimers()
        const { result } = renderHook(() => useToast(), { wrapper: wrap })
        const base = { body: '', sessionId: '', url: '' }
        act(() => { result.current.addToast({ ...base, key: 'stop:1', title: 'Stopping', durationMs: null }) })
        act(() => { vi.advanceTimersByTime(60_000) })
        expect(result.current.toasts).toHaveLength(1)
        // …and is taken down by its name
        act(() => { result.current.dismissToast('stop:1') })
        expect(result.current.toasts).toEqual([])
        // …whatever is up under another name stays
        act(() => { result.current.addToast({ ...base, key: 'stop:2', title: 'Other', durationMs: null }) })
        act(() => { result.current.dismissToast('stop:1') })
        expect(result.current.toasts.map((toast) => toast.title)).toEqual(['Other'])
    })
})
