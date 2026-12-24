import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import SettingsStoragePage from './storage'

const tokenFor = (ns: string) => `x.${btoa(JSON.stringify({ ns }))}.x`
const context = { token: '', baseUrl: '' }

const getSqliteStorageUsage = vi.fn().mockResolvedValue({
    path: 'C:\\hapi\\hapi.db',
    databaseBytes: 1,
    walBytes: 2,
    shmBytes: 3,
    totalBytes: 6,
})

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({ api: { getSqliteStorageUsage }, ...context }),
}))

function renderPage(queryClient: QueryClient) {
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SettingsStoragePage />
            </I18nProvider>
        </QueryClientProvider>,
    )
}

describe('SettingsStoragePage', () => {
    beforeEach(() => {
        getSqliteStorageUsage.mockClear()
        Object.assign(context, { token: tokenFor('default'), baseUrl: 'http://hub.local' })
    })

    it('uses paired button theme colors and shows a single chart card without a duplicate exact-sizes table', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        renderPage(queryClient)

        const refreshButton = screen.getByRole('button', { name: /refresh/i })
        expect(refreshButton).toHaveClass('bg-[var(--app-button)]')
        expect(refreshButton).toHaveClass('text-[var(--app-button-text)]')
        expect(refreshButton).not.toHaveClass('text-white')

        await waitFor(() => {
            expect(screen.getByRole('img', { name: /Relative share/i })).toBeInTheDocument()
        })

        expect(screen.queryByRole('heading', { name: /Exact sizes/i })).not.toBeInTheDocument()
        expect(screen.getByTestId('storage-pie-legend-database')).toBeInTheDocument()
        expect(screen.getByTestId('storage-pie-total')).toBeInTheDocument()
        expect(screen.getByTestId('storage-pie-path')).toHaveTextContent('C:\\hapi\\hapi.db')
    })

    it('does not show or refetch the previous owner\'s cached usage after a same-tab account change', async () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const ownerPage = renderPage(queryClient)
        expect(await screen.findByTestId('storage-pie-path')).toHaveTextContent('C:\\hapi\\hapi.db')
        ownerPage.unmount()

        context.token = tokenFor('tenant')
        renderPage(queryClient)

        expect(screen.queryByTestId('storage-pie-path')).not.toBeInTheDocument()
        expect(screen.getByText('Only the hub owner can view this page.')).toBeInTheDocument()
        expect(getSqliteStorageUsage).toHaveBeenCalledTimes(1)
        expect(queryClient.getQueryData([...queryKeys.sqliteStorage, 'default', 'http://hub.local'])).toBeDefined()
    })
})
