import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { queryKeys } from '@/lib/query-keys'
import type { GithubCredentialCheck, GithubCredentialStatus } from '@/api/client'
import SettingsGithubPage from './github'

// A fine-grained check doesn't matter here, only that the payload decodes to
// the owner namespace -- getNamespaceFromToken (SettingsNav.tsx) reads this.
const OWNER_TOKEN = `x.${btoa(JSON.stringify({ ns: 'default' }))}.y`

const NOT_CONFIGURED: GithubCredentialStatus = {
    configured: false,
    hint: null,
    broadScopeWarning: false,
    check: null,
    confirmedExpiresAt: null,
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

    describe('page served over cleartext HTTP', () => {
        let originalLocation: Location

        beforeEach(() => {
            originalLocation = window.location
        })

        afterEach(() => {
            Object.defineProperty(window, 'location', { configurable: true, value: originalLocation })
        })

        function setPageOrigin(href: string) {
            Object.defineProperty(window, 'location', {
                configurable: true,
                value: { ...originalLocation, href, origin: new URL(href).origin },
            })
        }

        it('hides the token field and shows the cleartext warning instead, when the page itself was served over plain HTTP on a non-loopback host', async () => {
            setPageOrigin('http://192.168.1.50:3006/settings/github')
            renderPage()

            await screen.findByText(/served over plain HTTP/i)
            expect(screen.queryByLabelText(/personal access token/i)).not.toBeInTheDocument()
        })

        it('hides the token-creation guidance too -- pointless to tell someone how to create a token they cannot safely paste on this page yet', async () => {
            setPageOrigin('http://192.168.1.50:3006/settings/github')
            renderPage()

            await screen.findByText(/served over plain HTTP/i)
            expect(screen.queryByText(/create a least-privilege token/i)).not.toBeInTheDocument()
        })

        it('still shows the token field over HTTPS, even on a non-loopback host', async () => {
            setPageOrigin('https://192.168.1.50:3006/settings/github')
            renderPage()

            await screen.findByLabelText(/personal access token/i)
            expect(screen.queryByText(/served over plain HTTP/i)).not.toBeInTheDocument()
        })

        it('still shows the configured-credential view (hint, Remove, Check now) on a cleartext origin -- the gate only ever hides the SETUP form, there is no token field to protect once one is already saved', async () => {
            fetchGithubCredential.mockResolvedValue({ ...NOT_CONFIGURED, configured: true, hint: '••••cdef' })
            setPageOrigin('http://192.168.1.50:3006/settings/github')
            renderPage()

            await screen.findByText('••••cdef')
            expect(screen.getByRole('button', { name: /remove/i })).toBeInTheDocument()
            expect(screen.getByRole('button', { name: /check now/i })).toBeInTheDocument()
            expect(screen.queryByText(/served over plain HTTP/i)).not.toBeInTheDocument()
        })

        it('still shows the token field over plain HTTP on localhost -- that traffic never leaves the machine', async () => {
            setPageOrigin('http://localhost:3006/settings/github')
            renderPage()

            await screen.findByLabelText(/personal access token/i)
            expect(screen.queryByText(/served over plain HTTP/i)).not.toBeInTheDocument()
        })
    })

    function configuredStatus(check: GithubCredentialCheck, confirmedExpiresAt: string | null = null): GithubCredentialStatus {
        return { configured: true, hint: '••••cdef', broadScopeWarning: false, check, confirmedExpiresAt, revision: 1 }
    }

    const PAST = new Date(Date.now() - 86_400_000).toISOString()
    const BASE_CHECK: GithubCredentialCheck = {
        result: 'valid',
        login: 'octocat',
        expiresAt: PAST,
        expiredReason: null,
        visibleRepoCount: 0,
        visibleRepos: [],
        hasMoreRepos: false,
        visibleReposError: null,
        classicScopes: null,
        error: null,
        checkedAt: new Date(0).toISOString(),
    }

    it('labels a past expiry as a neutral "recorded" date, not "Expired", when GitHub accepted the request despite the stale header', async () => {
        fetchGithubCredential.mockResolvedValue(configuredStatus({ ...BASE_CHECK, result: 'valid', expiredReason: null, expiresAt: PAST }))
        renderPage()

        await screen.findByText(/^Recorded expiry: /)
        expect(screen.queryByText(/^Expired/)).not.toBeInTheDocument()
    })

    it('labels a past expiry as a neutral "recorded" date, not "Expired", when the result was only inferred from the clock, not confirmed by GitHub', async () => {
        fetchGithubCredential.mockResolvedValue(configuredStatus({ ...BASE_CHECK, result: 'expired', expiredReason: 'inferred', expiresAt: PAST }, PAST))
        renderPage()

        await screen.findByText(/^Recorded expiry: /)
        expect(screen.queryByText(/^Expired/)).not.toBeInTheDocument()
    })

    it('reserves the "Expired" date label for a GitHub-confirmed expiry', async () => {
        fetchGithubCredential.mockResolvedValue(configuredStatus({ ...BASE_CHECK, result: 'expired', expiredReason: 'confirmed', expiresAt: PAST }))
        renderPage()

        await screen.findByText(/^Expired/)
        expect(screen.queryByText(/recorded expiry/i)).not.toBeInTheDocument()
    })

    it('falls back to the neutral "Recorded expiry" label, not "Expired", when a confirmed expiry\'s carried-forward date is still in the future -- "Expired {future date}" is just as self-contradictory to a reader as "Expires {date}" was', async () => {
        const futureDate = new Date(Date.now() + 86_400_000).toISOString()
        fetchGithubCredential.mockResolvedValue(configuredStatus({ ...BASE_CHECK, result: 'expired', expiredReason: 'confirmed', expiresAt: futureDate }))
        renderPage()

        await screen.findByText(/^Recorded expiry: /)
        expect(screen.queryByText(/^Expired/)).not.toBeInTheDocument()
        expect(screen.queryByText(/^Expires /)).not.toBeInTheDocument()
    })

    it('displays the CONFIRMED date actually used for the inference, not the 401\'s own fresher-but-unconfirmed header date -- otherwise the date on screen would disagree with the "recorded expiry has also passed" headline above it', async () => {
        const confirmedPastDate = new Date(Date.now() - 86_400_000).toISOString()
        const freshUnconfirmedFutureDate = new Date(Date.now() + 86_400_000).toISOString()
        fetchGithubCredential.mockResolvedValue(
            configuredStatus(
                { ...BASE_CHECK, result: 'expired', expiredReason: 'inferred', expiresAt: freshUnconfirmedFutureDate },
                confirmedPastDate
            )
        )
        renderPage()

        const dateLine = await screen.findByText(/^Recorded expiry: /)
        expect(dateLine.textContent).toContain(new Date(confirmedPastDate).toLocaleString())
        expect(dateLine.textContent).not.toContain(new Date(freshUnconfirmedFutureDate).toLocaleString())
    })
})
