import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { readSessionListView, useSessionListView } from './useSessionListView'

afterEach(() => {
    localStorage.clear()
})

describe('useSessionListView', () => {
    it('defaults to last-message order, all sessions and active first', () => {
        expect(readSessionListView()).toEqual({ sort: 'last-message', status: 'all', activeFirst: true, onlineMachinesOnly: false, unreadOnly: false })
    })

    it('falls back to defaults for unknown stored values', () => {
        localStorage.setItem('hapi-session-list-sort', 'activity')
        localStorage.setItem('hapi-session-list-status', 'bogus')
        expect(readSessionListView()).toEqual({ sort: 'last-message', status: 'all', activeFirst: true, onlineMachinesOnly: false, unreadOnly: false })
    })

    it('carries the legacy active-only setting over as the Active status', () => {
        localStorage.setItem('hapi-show-active-sessions-only', 'true')
        expect(readSessionListView().status).toBe('active')
    })

    it('persists choices, storing defaults as absent keys', () => {
        const { result } = renderHook(() => useSessionListView())
        act(() => result.current.setView({ sort: 'created', status: 'archived', activeFirst: false, unreadOnly: true }))
        expect(result.current.view).toEqual({ sort: 'created', status: 'archived', activeFirst: false, onlineMachinesOnly: false, unreadOnly: true })
        expect(readSessionListView()).toEqual(result.current.view)

        act(() => result.current.setView({ sort: 'last-message', status: 'all', activeFirst: true, unreadOnly: false }))
        expect(localStorage.length).toBe(0)
    })

    it('persists online machines independently of status and syncs across tabs', () => {
        const key = 'hapi-session-list-online-machines-only'
        const { result } = renderHook(() => useSessionListView())
        act(() => result.current.setView({ onlineMachinesOnly: true }))
        act(() => result.current.setView({ status: 'archived' }))
        expect(readSessionListView().onlineMachinesOnly).toBe(true)
        act(() => {
            localStorage.removeItem(key)
            window.dispatchEvent(new StorageEvent('storage', { key }))
        })
        expect(result.current.view.onlineMachinesOnly).toBe(false)
        expect(result.current.view.status).toBe('archived')
    })

    it('persists the unread-only filter, off by default', () => {
        expect(readSessionListView().unreadOnly).toBe(false)
        const { result } = renderHook(() => useSessionListView())
        act(() => result.current.setView({ unreadOnly: true }))
        expect(localStorage.getItem('hapi-session-list-unread-only')).toBe('true')
        expect(readSessionListView().unreadOnly).toBe(true)
        act(() => result.current.setView({ unreadOnly: false }))
        expect(localStorage.length).toBe(0)
    })
})
