import type { StorageUsageResponse, StorageUsageSession } from '@hapi/protocol/apiTypes'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import SettingsStoragePage from './storage'

const tokenFor = (ns: string) => `x.${btoa(JSON.stringify({ ns }))}.x`
const context = { token: '', baseUrl: '' }
const getStorageUsage = vi.fn()
const startStorageCleanup = vi.fn().mockResolvedValue({ running: true, total: 3, deleted: 0, failed: [] })

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getStorageUsage, startStorageCleanup }, ...context }),
}))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
    ...await importOriginal<typeof import('@tanstack/react-router')>(),
    Link: ({ params, children }: { params: { sessionId: string }; children: React.ReactNode }) =>
        <a href={`/sessions/${params.sessionId}`}>{children}</a>,
}))

const MB = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000
const session = (id: string, daysAgo: number, agent: string, mb: number, more: Partial<StorageUsageSession> = {}): StorageUsageSession => ({
    id, title: `${id} title`, agent, active: false, lastUsedAt: Date.now() - daysAgo * DAY, bytes: mb * MB, deletable: true, ...more
})
const usage: StorageUsageResponse = {
    path: '/data/hapi.db',
    totalBytes: 200 * MB,
    freeBytes: 5 * MB,
    scan: 'done',
    sessions: [
        session('live', 0, 'claude', 10, { active: true, deletable: false }),
        session('month', 40, 'codex', 25),
        session('pinned', 45, 'codex', 5, { deletable: false }),
        session('old', 100, 'codex', 50),
        session('other', 100, 'claude', 6),
        session('ancient', 800, 'codex', 4),
    ],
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
        getStorageUsage.mockResolvedValue({ ...usage, scan: 'running', sessions: null })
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
        const rows = () => within(screen.getByTestId('storage-bar').nextElementSibling as HTMLElement)
            .getAllByRole('listitem').map((row) => row.textContent)
        await screen.findByTestId('storage-bar')
        expect(rows()).toEqual([
            'Past day10 MB · 10%Sessions: 1',
            '1–2 months ago30 MB · 30%Sessions: 2',
            '3–4 months ago56 MB · 56%Sessions: 2',
            'Over a year ago4 MB · 4%Sessions: 1',
        ])
        expect(screen.getByTestId('storage-bar').children).toHaveLength(4)

        fireEvent.click(screen.getByRole('radio', { name: 'Agent' }))
        expect(rows()).toEqual(['Codex84 MB · 84%Sessions: 4', 'Claude16 MB · 16%Sessions: 2'])

        expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', '/sessions/old')
        expect(screen.getByRole('button', { name: 'Delete live title' })).toBeDisabled()
    })

    it('deletes exactly the confirmed sessions, then shows what failed', async () => {
        renderPage()
        fireEvent.click(await screen.findByRole('radio', { name: '30 days' }))
        fireEvent.change(screen.getByRole('combobox', { name: 'Agent' }), { target: { value: 'codex' } })
        fireEvent.click(screen.getByRole('button', { name: 'Delete old sessions…' }))

        const dialog = await screen.findByRole('dialog')
        expect(dialog).toHaveTextContent('Sessions to delete: 3')
        expect(dialog).toHaveTextContent('Approximate message size: 79 MB')
        expect(dialog).toHaveTextContent('This action cannot be undone.')

        getStorageUsage.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
            ...usage,
            cleanup: { running: false, total: 3, deleted: 2, failed: [{ id: 'stuck', title: 'Stuck', error: 'Fork is pending' }] },
        })
        fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
        await waitFor(() => expect(startStorageCleanup).toHaveBeenCalledWith({
            sessionIds: ['month', 'old', 'ancient'], lastUsedBefore: expect.any(Number)
        }))
        // The first status request fails; polling still picks up the result.
        expect(await screen.findByText('Deleting sessions: 0 of 3')).toBeInTheDocument()
        expect(await screen.findByText('Last clean-up: 2 of 3 sessions deleted', {}, { timeout: 3_000 })).toBeInTheDocument()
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
