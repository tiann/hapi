import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MACHINE_CAPABILITIES } from '@hapi/protocol'
import { ApiError, type ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import type { Machine, Session } from '@/types/api'
import { SessionRestartButton } from './SessionRestartButton'

const machine = {
    id: 'm1', active: true,
    metadata: { capabilities: [MACHINE_CAPABILITIES.SessionBuildReport], startedCliMtimeMs: 2, installedCliMtimeMs: 2 }
} as unknown as Machine

function renderButton(build: number, restartSession = vi.fn()) {
    const onRestarted = vi.fn()
    const session = { id: 's1', active: true, metadata: { machineId: 'm1', startedBy: 'runner', startedCliMtimeMs: build } } as unknown as Session
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ToastProvider>
                <I18nProvider>
                    <SessionRestartButton api={{ restartSession } as unknown as ApiClient} session={session} machine={machine} onRestarted={onRestarted} />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    )
    return { restartSession, onRestarted }
}

describe('SessionRestartButton', () => {
    afterEach(cleanup)

    it('is hidden when the session runs its runner\'s build', () => {
        renderButton(2)
        expect(screen.queryByRole('button')).toBeNull()
    })

    it('restarts an idle session without asking', async () => {
        const result = { ok: true, sessionId: 's1', resumed: true }
        const { restartSession, onRestarted } = renderButton(1, vi.fn().mockResolvedValue(result))
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        await waitFor(() => expect(onRestarted).toHaveBeenCalledWith(result))
        expect(restartSession).toHaveBeenCalledExactlyOnceWith('s1', false)
        expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('asks before it interrupts a busy session', async () => {
        const restartSession = vi.fn()
            .mockRejectedValueOnce(new ApiError('Session is busy', 409, 'session_busy'))
            .mockResolvedValueOnce({ ok: true, sessionId: 's1', resumed: true })
        const { onRestarted } = renderButton(1, restartSession)
        fireEvent.click(screen.getByRole('button', { name: 'Restart' }))
        const dialog = await screen.findByRole('dialog')
        expect(restartSession).toHaveBeenCalledTimes(1)
        fireEvent.click([...dialog.querySelectorAll('button')].find((button) => button.textContent === 'Restart')!)
        await waitFor(() => expect(onRestarted).toHaveBeenCalled())
        expect(restartSession).toHaveBeenLastCalledWith('s1', true)
    })
})
