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
            // The mutation's own onSuccess also triggers invalidateQueries --
            // a follow-up refetch that, if it succeeded, would independently
            // re-affirm the true (999) state regardless of whether
            // applyStatus's own guard did its job, masking exactly the
            // defect this assertion exists to catch. Failing it isolates
            // applyStatus's behavior as the only thing that can save revision
            // 999 from the mutation's own stale (6) response.
            fetchGithubCredential.mockRejectedValueOnce(new Error('network blip'))
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        onlineManager.setOnline(true)

        await waitFor(() => expect(setGithubCredential).toHaveBeenCalled())
        expect(setGithubCredential).toHaveBeenCalledWith('github_pat_abcdef1234', 5)

        // The resumed mutation's own response (revision 6, per beforeEach's
        // mock) is now STALE relative to the concurrent write's revision 999
        // already sitting in the cache -- applyStatus's revision guard must
        // keep 999, not clobber it back down to the mutation's own response.
        await waitFor(() => expect(queryClient.getQueryData(statusQueryKey)).toMatchObject({ revision: 999 }))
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
            // Same reasoning as the save test's matching line: a successful
            // follow-up refetch would mask the defect this assertion exists
            // to catch, by independently re-affirming 999 regardless of
            // applyStatus's own guard.
            fetchGithubCredential.mockRejectedValueOnce(new Error('network blip'))
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        onlineManager.setOnline(true)

        await waitFor(() => expect(clearGithubCredential).toHaveBeenCalled())
        expect(clearGithubCredential).toHaveBeenCalledWith(5)

        // Same reasoning as the save test above: the resumed mutation's own
        // response (revision 6) is stale relative to the concurrent write's
        // revision 999 already cached -- applyStatus must keep 999.
        await waitFor(() => expect(queryClient.getQueryData(statusQueryKey)).toMatchObject({ revision: 999 }))
    })

    it('does not let a delayed Check now response restore a credential a concurrent Remove (observed via the status poll) already took away', async () => {
        fetchGithubCredential.mockResolvedValueOnce({ ...NOT_CONFIGURED, configured: true, hint: '••••cdef', revision: 5 })
        const { queryClient, statusQueryKey } = renderPage()

        const recheckButton = await screen.findByRole('button', { name: /check now/i })

        // The recheck response is slow to arrive -- hold it open so a
        // concurrent write from elsewhere (another tab's Remove, surfaced
        // here via the status poll observing the newer revision, exactly
        // as a real poll would) can land first.
        let resolveRecheck!: (status: typeof NOT_CONFIGURED) => void
        recheckGithubCredential.mockReturnValueOnce(new Promise((resolve) => { resolveRecheck = resolve }))
        fireEvent.click(recheckButton)
        await new Promise((resolve) => setTimeout(resolve, 0))

        await act(async () => {
            queryClient.setQueryData(statusQueryKey, { ...NOT_CONFIGURED, revision: 6 })
            await new Promise((resolve) => setTimeout(resolve, 0))
        })
        await screen.findByText(/create a least-privilege token/i)

        // The recheck's own follow-up refetch (invalidateQueries) fails --
        // the fix must not depend on that refetch succeeding to recover.
        fetchGithubCredential.mockRejectedValueOnce(new Error('network blip'))

        await act(async () => {
            resolveRecheck({ ...NOT_CONFIGURED, configured: true, hint: '••••cdef', revision: 5 })
            await new Promise((resolve) => setTimeout(resolve, 0))
        })

        // The stale (pre-removal) recheck response must not resurrect the
        // credential the newer revision already removed.
        expect(screen.queryByText('••••cdef')).not.toBeInTheDocument()
        expect(screen.getByText(/create a least-privilege token/i)).toBeInTheDocument()
    })

    it('stops the expiry-watch interval once the recorded expiry passes, instead of re-rendering forever', async () => {
        vi.useFakeTimers()
        try {
            const now = Date.now()
            // 90s out: the first 60s tick (EXPIRY_WATCH_INTERVAL_MS) is still
            // before expiry; the second crosses it.
            const futureExpiry = new Date(now + 90_000).toISOString()
            fetchGithubCredential.mockResolvedValue({
                configured: true,
                hint: '••••cdef',
                broadScopeWarning: false,
                check: {
                    result: 'valid',
                    login: 'octocat',
                    expiresAt: futureExpiry,
                    expiredReason: null,
                    visibleRepoCount: 0,
                    visibleRepos: [],
                    hasMoreRepos: false,
                    visibleReposError: null,
                    classicScopes: null,
                    error: null,
                    checkedAt: new Date(now).toISOString(),
                },
                confirmedExpiresAt: null,
                revision: 1,
            })
            // Spying on global clearInterval alone is too broad -- TanStack
            // Query's own internals (the 5-min status poll, etc.) also call
            // it for unrelated reasons. Capture the specific interval id
            // this effect creates (the one at exactly EXPIRY_WATCH_INTERVAL_MS,
            // 60s) and assert cleanup against THAT id, not clearInterval in
            // general. Filtering on the delay value alone would silently
            // capture the wrong interval if a second 60s timer is ever
            // added anywhere on this page -- the count assertion below
            // makes that collision fail loudly instead of passing quietly.
            let sixtySecondIntervalCount = 0
            let expiryIntervalId: unknown = null
            const realSetInterval = global.setInterval
            vi.spyOn(global, 'setInterval').mockImplementation(((fn: () => void, delay?: number, ...args: unknown[]) => {
                const id = realSetInterval(fn, delay, ...args)
                if (delay === 60_000) {
                    sixtySecondIntervalCount += 1
                    expiryIntervalId = id
                }
                return id
            }) as typeof setInterval)
            const clearIntervalSpy = vi.spyOn(global, 'clearInterval')
            renderPage()

            // Flush the initial async load (the query's promise, then
            // TanStack's notifyManager macrotask).
            await act(async () => {
                await vi.advanceTimersByTimeAsync(0)
            })
            expect(screen.getByText('••••cdef')).toBeInTheDocument()
            expect(sixtySecondIntervalCount).toBe(1)
            expect(expiryIntervalId).not.toBeNull()

            // Fake-timer interval handles don't compare usefully with
            // toHaveBeenCalledWith's deep equality -- compare the numeric
            // id (Node's Timeout supports Symbol.toPrimitive) instead.
            function clearedThisId() {
                return clearIntervalSpy.mock.calls.some((call) => Number(call[0]) === Number(expiryIntervalId))
            }

            // First tick: still before expiry (60s < 90s) -- the interval
            // must survive, nothing to clean up yet.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000)
            })
            expect(clearedThisId()).toBe(false)

            // Second tick: now past expiry (120s >= 90s) -- the fix's effect
            // dependency on expiryPassedSinceLastCheck must re-run the
            // effect and clean up the interval here, not run it forever.
            await act(async () => {
                await vi.advanceTimersByTimeAsync(60_000)
            })
            expect(clearedThisId()).toBe(true)
        } finally {
            vi.useRealTimers()
        }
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

        it('does not stack a stale-refresh notice on top of the cleartext warning when a poll fails on an unconfigured, cleartext-served page -- the cleartext warning already says everything there is to say when there is no field to protect either way', async () => {
            fetchGithubCredential.mockResolvedValueOnce(NOT_CONFIGURED)
            setPageOrigin('http://192.168.1.50:3006/settings/github')
            const { queryClient, statusQueryKey } = renderPage()

            await screen.findByText(/served over plain HTTP/i)

            fetchGithubCredential.mockRejectedValueOnce(new Error('network blip'))
            await act(async () => {
                await queryClient.refetchQueries({ queryKey: statusQueryKey }).catch(() => {})
                await new Promise((resolve) => setTimeout(resolve, 0))
            })

            expect(screen.getByText(/served over plain HTTP/i)).toBeInTheDocument()
            expect(screen.queryByText(/could not refresh/i)).not.toBeInTheDocument()
        })
    })

    describe('a failed status poll after a successful load', () => {
        it('shows the full load-error screen when the query has never yet had any data', async () => {
            fetchGithubCredential.mockRejectedValue(new Error('network blip'))
            renderPage()

            await screen.findByText(/could not load the current github credential status/i)
            expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument()
            expect(screen.queryByLabelText(/personal access token/i)).not.toBeInTheDocument()
        })

        it('keeps the last successfully loaded configured view (hint, Remove, Check now) instead of replacing it with the full error screen, when a background poll fails after an earlier success', async () => {
            fetchGithubCredential.mockResolvedValueOnce({ ...NOT_CONFIGURED, configured: true, hint: '••••cdef' })
            const { queryClient, statusQueryKey } = renderPage()

            await screen.findByText('••••cdef')

            fetchGithubCredential.mockRejectedValueOnce(new Error('network blip'))
            await act(async () => {
                await queryClient.refetchQueries({ queryKey: statusQueryKey }).catch(() => {})
                // TanStack's notifyManager schedules the resulting re-render via
                // setTimeout(0) (a macrotask), so this flush is required before any
                // assertion below reflects the post-refetch DOM -- without it, a
                // synchronous getByText/getByRole here would still see the PRE-refetch
                // render and pass trivially regardless of whether the fix is present,
                // same false-green shape this PR already hit once in round 13.
                await new Promise((resolve) => setTimeout(resolve, 0))
            })

            // ...with a stale-refresh notice, not the full load-error screen.
            await screen.findByText(/could not refresh/i)
            // The already-loaded view survives the failed refresh...
            expect(screen.getByText('••••cdef')).toBeInTheDocument()
            expect(screen.getByRole('button', { name: /remove/i })).toBeInTheDocument()
            expect(screen.getByRole('button', { name: /check now/i })).toBeInTheDocument()
            expect(screen.queryByText(/could not load the current github credential status/i)).not.toBeInTheDocument()
        })

        it('keeps an in-progress password field intact when a background poll fails while the credential is not yet configured', async () => {
            fetchGithubCredential.mockResolvedValueOnce(NOT_CONFIGURED)
            const { queryClient, statusQueryKey } = renderPage()

            const input = await screen.findByLabelText(/personal access token/i)
            fireEvent.change(input, { target: { value: 'github_pat_still_typing' } })

            fetchGithubCredential.mockRejectedValueOnce(new Error('network blip'))
            await act(async () => {
                await queryClient.refetchQueries({ queryKey: statusQueryKey }).catch(() => {})
                await new Promise((resolve) => setTimeout(resolve, 0))
            })

            await screen.findByText(/could not refresh/i)
            expect(screen.getByLabelText(/personal access token/i)).toHaveValue('github_pat_still_typing')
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
