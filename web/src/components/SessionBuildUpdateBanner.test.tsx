import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionBuildUpdateBanner } from './SessionBuildUpdateBanner'

describe('SessionBuildUpdateBanner', () => {
    it('names what the restart waits for and warns before forcing it', async () => {
        const onRestart = vi.fn(async () => {})
        const { rerender } = render(
            <I18nProvider>
                <SessionBuildUpdateBanner update={{ state: 'pending', waitingFor: ['background-tasks'] }} onRestart={onRestart} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-build-update').textContent).toContain('background tasks')
        fireEvent.click(screen.getByText('Restart now'))
        expect(onRestart).not.toHaveBeenCalled()
        fireEvent.click(screen.getAllByText('Restart now').at(-1)!)
        await waitFor(() => expect(onRestart).toHaveBeenCalledOnce())
        fireEvent.click(screen.getAllByText('Restart now')[0]!)

        rerender(
            <I18nProvider>
                <SessionBuildUpdateBanner update={{ state: 'restarting', waitingFor: [] }} onRestart={onRestart} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-build-update').textContent).not.toContain('Restart now')
        expect(screen.queryByText('Restart this session now?')).toBeNull()
    })

    it('warns about the files an older version deletes, and shows why the hub refused', async () => {
        const onRestart = async () => {
            throw new ApiError('HTTP 409 Conflict: {"error":"Machine is offline"}', 409, undefined, '{"error":"Machine is offline"}')
        }
        render(
            <I18nProvider>
                <SessionBuildUpdateBanner update={{ state: 'pending', waitingFor: ['older-version'] }} onRestart={onRestart} />
            </I18nProvider>
        )
        fireEvent.click(screen.getByText('Restart now'))
        expect(screen.getByText(/deletes uploaded files/)).toBeTruthy()
        fireEvent.click(screen.getAllByText('Restart now').at(-1)!)
        expect(await screen.findByText('Machine is offline')).toBeTruthy()
    })
})
