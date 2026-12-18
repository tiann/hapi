import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import type { GithubCredentialStatus } from '@/api/client'
import SettingsGithubPage from './github'

// A fine-grained check doesn't matter here, only that the payload decodes to
// the owner namespace -- getNamespaceFromToken (SettingsNav.tsx) reads this.
const OWNER_TOKEN = `x.${btoa(JSON.stringify({ ns: 'default' }))}.y`

const NOT_CONFIGURED: GithubCredentialStatus = {
    configured: false,
    hint: null,
    broadScopeWarning: false,
    check: null,
    revision: 5,
}

const fetchGithubCredential = vi.fn()
const setGithubCredential = vi.fn()
const clearGithubCredential = vi.fn()
const recheckGithubCredential = vi.fn()

vi.mock('@/lib/app-context', () => ({
    useAppContext: () => ({
        api: { fetchGithubCredential, setGithubCredential, clearGithubCredential, recheckGithubCredential },
        token: OWNER_TOKEN,
        baseUrl: 'http://hub.local',
    }),
}))

function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const statusQueryKey = [...queryKeys.githubCredential, 'default', 'http://hub.local']
    render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <SettingsGithubPage />
            </I18nProvider>
        </QueryClientProvider>,
    )
    return { queryClient, statusQueryKey }
}

describe('SettingsGithubPage', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        fetchGithubCredential.mockResolvedValue(NOT_CONFIGURED)
        setGithubCredential.mockResolvedValue({ ...NOT_CONFIGURED, configured: true, hint: '••••cdef', revision: 6 })
        clearGithubCredential.mockResolvedValue({ ...NOT_CONFIGURED, revision: 6 })
    })

    afterEach(() => {
        cleanup()
        onlineManager.setOnline(true)
    })

    it('a save paused offline resumes using the revision captured at click time, not the value a concurrent write left in the cache while it was paused', async () => {
        const { queryClient, statusQueryKey } = renderPage()

        const input = await screen.findByLabelText(/personal access token/i)
        fireEvent.change(input, { target: { value: 'github_pat_abcdef1234' } })

        // networkMode: 'online' (the default) pauses a mutation while
        // offline instead of running mutationFn at all -- it only runs once
        // the browser comes back online, and by then any number of
        // re-renders (each with a fresh mutationFn closure) may have
        // happened. A live read of statusQuery.data at that later point is
        // exactly the bug finding #1 described; mutate()'s own argument is
        // frozen at the moment it was called, before any of that.
        onlineManager.setOnline(false)
        fireEvent.click(screen.getByRole('button', { name: /save/i }))
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(setGithubCredential).not.toHaveBeenCalled()

        // A concurrent write (another tab's Check now, or a poll) lands
        // while this mutation sits paused, offline, waiting to reconnect.
        // TanStack's notifyManager schedules subscriber notifications via
        // setTimeout(0) (a macrotask, not a microtask), so the inner
        // setTimeout is needed for act() to actually flush the resulting
        // re-render -- and that re-render matters because useMutation
        // re-applies its (fresh-closure) options to the paused mutation on
        // every render. Without flushing it, this races non-deterministically
        // against React's own scheduling instead of reliably exercising it.
        await act(async () => {
            queryClient.setQueryData(statusQueryKey, { ...NOT_CONFIGURED, revision: 999 })
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        onlineManager.setOnline(true)

        await waitFor(() => expect(setGithubCredential).toHaveBeenCalled())
        expect(setGithubCredential).toHaveBeenCalledWith('github_pat_abcdef1234', 5)
    })

    it('a remove paused offline resumes using the revision captured at click time, not the value a concurrent write left in the cache while it was paused', async () => {
        fetchGithubCredential.mockResolvedValue({ ...NOT_CONFIGURED, configured: true, hint: '••••cdef' })
        vi.spyOn(window, 'confirm').mockReturnValue(true)
        const { queryClient, statusQueryKey } = renderPage()

        const removeButton = await screen.findByRole('button', { name: /remove/i })
        onlineManager.setOnline(false)
        fireEvent.click(removeButton)
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(clearGithubCredential).not.toHaveBeenCalled()

        await act(async () => {
            queryClient.setQueryData(statusQueryKey, { ...NOT_CONFIGURED, configured: true, hint: '••••cdef', revision: 999 })
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        onlineManager.setOnline(true)

        await waitFor(() => expect(clearGithubCredential).toHaveBeenCalled())
        expect(clearGithubCredential).toHaveBeenCalledWith(5)
    })
})
