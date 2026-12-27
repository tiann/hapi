import type { StorageUsageGroup, StorageUsageResponse } from '@hapi/protocol/apiTypes'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsStoragePage from './storage'

const tokenFor = (ns: string) => `x.${btoa(JSON.stringify({ ns }))}.x`
const context = { token: '', baseUrl: '' }
const getStorageUsage = vi.fn()
const startStorageCleanup = vi.fn().mockResolvedValue({ running: true, total: 6, deleted: 0, failed: [] })

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getStorageUsage, startStorageCleanup }, ...context }),
}))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...await importOriginal<typeof import('@tanstack/react-router')>(),
    Link: ({ params, children }: { params: { sessionId: string }; children: React.ReactNode }) =>
        <a href={`/sessions/${params.sessionId}`}>{children}</a>,
}))

const MB = 1024 * 1024
const group = (age: StorageUsageGroup['age'], agent: string, sessions: number, mb: number): StorageUsageGroup => ({
    age, agent, sessions, bytes: mb * MB, deletableSessions: sessions - 1, deletableBytes: (mb - 1) * MB
})
const usage: StorageUsageResponse = {
    path: '/data/hapi.db',
    totalBytes: 200 * MB,
    freeBytes: 5 * MB,
    scan: 'done',
    usage: {
        groups: [group('under7', 'claude', 2, 10), group('30to90', 'codex', 3, 30), group('over90', 'codex', 5, 60)],
        largest: [
            { id: 'big', title: 'Big one', agent: 'codex', active: false, lastUsedAt: 1, bytes: 40 * MB },
            { id: 'live', title: 'Live one', agent: 'claude', active: true, lastUsedAt: 1, bytes: 9 * MB },
        ],
    },
    cleanup: null,
}

function renderPage(queryClient = new QueryClient()) {
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider><SettingsStoragePage /></I18nProvider>
        </QueryClientProvider>,
    )
}

describe('SettingsStoragePage', () => {
    beforeEach(() => {
        getStorageUsage.mockReset().mockResolvedValue(usage)
        startStorageCleanup.mockClear()
        Object.assign(context, { token: tokenFor('default'), baseUrl: 'http://hub.local' })
    })

    it('shows the total before the sizes are measured', async () => {
        getStorageUsage.mockResolvedValue({ ...usage, scan: 'running', usage: null })
        renderPage()
        expect(await screen.findByText('200 MB')).toBeInTheDocument()
        expect(screen.getByText('Measuring message sizes…')).toBeInTheDocument()
    })

    it('can retry after a failed load', async () => {
        getStorageUsage.mockRejectedValueOnce(new Error('offline'))
        renderPage()
        fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
        expect(await screen.findByText('200 MB')).toBeInTheDocument()
    })

    it('charts the same bytes by age or by agent', async () => {
        renderPage()
        expect(await screen.findByTestId('storage-row-over90')).toHaveTextContent('60 MB · 60%Sessions: 5')
        expect(screen.getByTestId('storage-row-7to30')).toHaveTextContent('0 B · 0%')

        fireEvent.click(screen.getByRole('radio', { name: 'Agent' }))
        expect(screen.getByTestId('storage-row-codex')).toHaveTextContent('90 MB · 90%Sessions: 8')

        expect(screen.getByRole('link', { name: 'Big one' })).toHaveAttribute('href', '/sessions/big')
        expect(screen.getByRole('button', { name: 'Delete Live one' })).toBeDisabled()
    })

    it('confirms the count and size before cleaning up, then shows what failed', async () => {
        renderPage()
        fireEvent.click(await screen.findByRole('radio', { name: '30 days' }))
        fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), { target: { value: 'codex' } })
        fireEvent.click(screen.getByRole('button', { name: 'Delete old sessions…' }))

        const dialog = await screen.findByRole('dialog')
        expect(dialog).toHaveTextContent('Sessions to delete: 6')
        expect(dialog).toHaveTextContent('Approximate message size: 88 MB')
        expect(dialog).toHaveTextContent('This action cannot be undone.')

        getStorageUsage.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
            ...usage,
            cleanup: { running: false, total: 6, deleted: 5, failed: [{ id: 'stuck', title: 'Stuck', error: 'Fork is pending' }] },
        })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(startStorageCleanup).toHaveBeenCalledWith({ olderThanDays: 30, agent: 'codex', sessions: 6 }))
        // The first status request fails; polling still picks up the result.
        expect(await screen.findByText('Deleting sessions: 0 of 6')).toBeInTheDocument()
        expect(await screen.findByText('Last clean-up: 5 of 6 sessions deleted', {}, { timeout: 3_000 })).toBeInTheDocument()
        expect(screen.getByText(/Fork is pending/)).toBeInTheDocument()
    })

    it('does not show the previous owner\'s cached usage after a same-tab account change', async () => {
        const queryClient = new QueryClient()
        const ownerPage = renderPage(queryClient)
        expect(await screen.findByText('/data/hapi.db')).toBeInTheDocument()
        ownerPage.unmount()

        context.token = tokenFor('tenant')
        renderPage(queryClient)
        expect(screen.queryByText('/data/hapi.db')).not.toBeInTheDocument()
        expect(screen.getByText('Only the hub owner can view this page.')).toBeInTheDocument()
        expect(getStorageUsage).toHaveBeenCalledTimes(1)
    })
})
