import { describe, expect, it } from 'vitest'
import { renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useCursorChatStoreStatus } from './useCursorChatStoreStatus'

type HookSession = Parameters<typeof useCursorChatStoreStatus>[0]['session']

function isApplicable(session: HookSession): boolean {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    return renderHook(() => useCursorChatStoreStatus({ api: null, session }), { wrapper }).result.current.isApplicable
}

describe('useCursorChatStoreStatus applicability', () => {
    it('probes a stopped Cursor session by its stored native id', () => {
        expect(isApplicable({
            id: 's1', active: false,
            metadata: { path: '/p', host: 'h', flavor: 'cursor', cursorSessionId: 'cu-1' }
        })).toBe(true)
    })

    it('probes a stopped Cursor list row by its resolved agent session id', () => {
        expect(isApplicable({
            id: 's2', active: false,
            metadata: { path: '/p', flavor: 'cursor', agentSessionId: 'cu-1' }
        })).toBe(true)
    })

    it('does not probe an active session, a session without an id, or another flavor', () => {
        expect(isApplicable({
            id: 's3', active: true,
            metadata: { path: '/p', host: 'h', flavor: 'cursor', cursorSessionId: 'cu-1' }
        })).toBe(false)
        expect(isApplicable({
            id: 's4', active: false,
            metadata: { path: '/p', host: 'h', flavor: 'cursor' }
        })).toBe(false)
        expect(isApplicable({
            id: 's5', active: false,
            metadata: { path: '/p', host: 'h', flavor: 'claude', claudeSessionId: 'cl-1', cursorSessionId: 'cu-1' }
        })).toBe(false)
    })
})
