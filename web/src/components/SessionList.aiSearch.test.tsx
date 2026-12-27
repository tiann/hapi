import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterContextProvider } from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, type ApiClient } from '@/api/client'
import type { AiSearchAgentsResponse } from '@hapi/protocol'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

// Hosted under a subpath, so a link that ignores the base path shows up.
const rootRoute = createRootRoute()
const router = createRouter({
    routeTree: rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: '/settings/general' })
    ]),
    history: createMemoryHistory({ initialEntries: ['/hapi/'] }),
    basepath: '/hapi'
})

beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('hapi-pin-in-progress-sessions', 'off')
})
afterEach(cleanup)

function makeSession(id: string, name: string, path: string, updatedAt: number): SessionSummary {
    return {
        id, active: false, thinking: false, activeAt: updatedAt, updatedAt,
        metadata: { name, path, flavor: 'codex' },
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0, todoProgress: null,
        pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [],
        backgroundTaskCount: 0, futureScheduledMessageCount: 0, nextScheduledAt: null,
        attachedJob: null, attachedJobUpdatedAt: 0, model: null, effort: null
    }
}

const now = Date.now()
const newest = makeSession('newest', 'Newest work', '/work/alpha', now)
const middle = makeSession('middle', 'Middle work', '/work/beta', now - 1_000)
const oldest = makeSession('oldest', 'Oldest work', '/work/beta', now - 2_000)

function setup(sessions: SessionSummary[], usesTitleProvider = false, machineLabelsById?: Record<string, string>, isHubOwner = true) {
    const aiSearchSessions = vi.fn(async () => ({
        query: 'race', agent: 'provider', model: 'small', machineId: 'hub', keywords: [],
        candidateCount: 3, contentMatchCount: 0,
        results: [oldest, newest, middle].map((session, index) => ({ session, score: 0.9 - index / 10, reason: 'match' }))
    }))
    const getAiSearchAgents = vi.fn(async (): Promise<AiSearchAgentsResponse> => ({
        configuredAgent: 'auto', resolvedAgent: 'provider', resolvedModel: 'small',
        agents: [{ agent: 'provider', available: true, endpointId: 'e1', endpointHost: 'llm.example', ...(usesTitleProvider ? { usesTitleProvider } : {}) }]
    }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const list = (shown: SessionSummary[]) => (
        <QueryClientProvider client={queryClient}>
            <RouterContextProvider router={router as never}><ToastProvider><I18nProvider>
                <SessionList
                    sessions={shown}
                    machineLabelsById={machineLabelsById}
                    isHubOwner={isHubOwner}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={{ aiSearchSessions, getAiSearchAgents } as unknown as ApiClient}
                />
            </I18nProvider></ToastProvider></RouterContextProvider>
        </QueryClientProvider>
    )
    const { rerender } = render(list(sessions))
    const showSessions = (shown: SessionSummary[]) => rerender(list(shown))
    return { aiSearchSessions, getAiSearchAgents, queryClient, showSessions }
}

function enterAiQuery() {
    if (!screen.queryByRole('searchbox')) {
        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
    }
    fireEvent.click(screen.getByTestId('session-list-search-scope'))
    fireEvent.click(screen.getByTestId('session-list-search-scope'))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'race' } })
}

describe('SessionList AI search', () => {
    it('shows results in ranked order instead of by recency', async () => {
        const { aiSearchSessions } = setup([newest, middle, oldest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        await waitFor(() => expect(screen.getByText('Oldest work')).toBeInTheDocument())
        // beta, alpha, beta: project groups must not pull the two beta hits together.
        const text = screen.getByTestId('ai-search-results').textContent ?? ''
        const positions = ['Oldest work', 'Newest work', 'Middle work'].map(name => text.indexOf(name))
        expect(positions).not.toContain(-1)
        expect(positions).toEqual([...positions].sort((a, b) => a - b))
        expect(screen.getAllByText('Newest work')).toHaveLength(1)
        expect(aiSearchSessions).toHaveBeenCalledWith('race', expect.objectContaining({
            expectedRanker: { agent: 'provider', model: 'small', endpointId: 'e1' },
            sessionIds: expect.arrayContaining(['newest', 'middle', 'oldest'])
        }))
    })

    it('switches scope and submits from a focused field when a click does not move focus', async () => {
        // Safari: unless the press is prevented, the field blurs with no new focus target.
        const safariClick = (testId: string) => {
            const input = screen.getByRole('searchbox')
            input.focus()
            const button = screen.getByTestId(testId)
            if (fireEvent.mouseDown(button)) fireEvent.blur(input, { relatedTarget: null })
            if (button.isConnected) fireEvent.click(button)
        }
        const { aiSearchSessions } = setup([newest])
        fireEvent.click(screen.getByRole('button', { name: /^Search sessions/ }))
        safariClick('session-list-search-scope')
        safariClick('session-list-search-scope')
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'race' } })
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        safariClick('session-list-ai-search-submit')

        expect(screen.getByRole('searchbox')).toBeInTheDocument()
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
    })

    it('offers to dissolve a group from its ranked leader', async () => {
        const leader = { ...oldest, active: true }
        const member = { ...newest, active: true, metadata: { ...newest.metadata!, groupLeaderId: leader.id } }
        setup([leader, middle, member])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        const results = await screen.findByTestId('ai-search-results')

        fireEvent.contextMenu(within(results).getByText('Oldest work'))
        expect(screen.getByRole('menuitem', { name: 'Dissolve group' })).toBeInTheDocument()
    })

    it('names the title provider as recipient before anything is submitted', async () => {
        const { aiSearchSessions } = setup([newest], true)
        enterAiQuery()

        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent(
            "sends candidate titles, summaries, and message snippets to the hub's title provider (llm.example · small)"
        ))
        expect(aiSearchSessions).not.toHaveBeenCalled()
    })

    it('names a changed recipient above earlier results before a repeat search', async () => {
        const { aiSearchSessions, getAiSearchAgents, queryClient } = setup([newest, middle, oldest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        await waitFor(() => expect(screen.getByText('Oldest work')).toBeInTheDocument())

        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'auto', resolvedAgent: 'pi', resolvedModel: 'other',
            agents: [{ agent: 'pi', available: true }]
        })
        await queryClient.invalidateQueries()

        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('pi (other)'))
        expect(screen.getByText('Oldest work')).toBeInTheDocument()
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        expect(aiSearchSessions).toHaveBeenLastCalledWith('race', expect.objectContaining({
            expectedRanker: { agent: 'pi', model: 'other' }
        }))
    })

    it('names the runner machine when only the machine changes', async () => {
        const { getAiSearchAgents, queryClient } = setup([newest], false, {
            'aaaaaaaa-1': 'laptop', 'bbbbbbbb-2': 'server', 'dddddddd-4': 'twin', 'eeeeeeee-5': 'twin'
        })
        const useMachine = async (machineId: string) => {
            getAiSearchAgents.mockResolvedValue({
                configuredAgent: 'claude', resolvedAgent: 'claude', resolvedModel: 'haiku',
                agents: [{ agent: 'claude', available: true, machineId }]
            })
            await queryClient.invalidateQueries()
        }
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        for (const [machineId, shown] of [
            ['aaaaaaaa-1', 'claude (laptop · haiku)'],
            ['bbbbbbbb-2', 'claude (server · haiku)'],
            ['cccccccc-3', 'claude (cccccccc · haiku)'],
            ['dddddddd-4', 'claude (twin dddddddd · haiku)']
        ] as const) {
            await useMachine(machineId)
            await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent(shown))
        }
    })

    it('asks for a new search when the machine filter changes', async () => {
        const onMachine = (session: SessionSummary, machineId: string): SessionSummary =>
            ({ ...session, metadata: { ...session.metadata!, machineId } })
        const { aiSearchSessions } = setup(
            [onMachine(newest, 'machine-a'), onMachine(middle, 'machine-b'), onMachine(oldest, 'machine-a')],
            false,
            { 'machine-a': 'laptop', 'machine-b': 'server' }
        )
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        await waitFor(() => expect(screen.getByTestId('ai-search-results')).toBeInTheDocument())

        fireEvent.click(screen.getByRole('button', { name: /^server/ }))

        expect(screen.queryByTestId('ai-search-results')).not.toBeInTheDocument()
        expect(screen.queryByText('No matching sessions found')).not.toBeInTheDocument()
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        expect(aiSearchSessions).toHaveBeenLastCalledWith('race', expect.objectContaining({ sessionIds: ['middle'] }))
    })

    it('drops a hit whose session was deleted', async () => {
        const { showSessions } = setup([newest, middle, oldest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })
        await waitFor(() => expect(screen.getByText('Newest work')).toBeInTheDocument())

        showSessions([middle, oldest])

        expect(screen.queryByText('Newest work')).not.toBeInTheDocument()
        expect(screen.getByText('Oldest work')).toBeInTheDocument()
    })

    it('submits once while Enter is held or a search is running', async () => {
        const { aiSearchSessions } = setup([newest])
        aiSearchSessions.mockImplementation(() => new Promise(() => {}))
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        const input = screen.getByRole('searchbox')
        fireEvent.keyDown(input, { key: 'Enter', repeat: true })
        expect(aiSearchSessions).not.toHaveBeenCalled()
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.keyDown(input, { key: 'Enter', repeat: true })
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
    })

    it('sends the query as typed and drops results after a case-only edit', async () => {
        const { aiSearchSessions } = setup([newest])
        enterAiQuery()
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: ' UserID ' } })
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        fireEvent.keyDown(input, { key: 'Enter' })
        await waitFor(() => expect(screen.getByTestId('ai-search-results')).toBeInTheDocument())
        expect(aiSearchSessions).toHaveBeenLastCalledWith('UserID', expect.anything())

        fireEvent.change(input, { target: { value: 'userId' } })
        expect(screen.queryByTestId('ai-search-results')).not.toBeInTheDocument()
    })

    it('invites a search, not setup, once a ranker is ready', async () => {
        setup([newest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-ready')).toHaveTextContent('Press Enter to search with AI'))
        expect(screen.getByRole('link', { name: 'Change model' })).toBeInTheDocument()
        expect(screen.queryByRole('link', { name: 'Open settings' })).not.toBeInTheDocument()
    })

    it('asks for a shorter query instead of submitting one the hub rejects', async () => {
        const { aiSearchSessions } = setup([newest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'x'.repeat(501) } })

        expect(screen.getByRole('alert')).toHaveTextContent('501 characters')
        expect(screen.getByTestId('session-list-ai-search-submit')).toBeDisabled()
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(aiSearchSessions).not.toHaveBeenCalled()

        fireEvent.change(input, { target: { value: ` ${'x'.repeat(500)} ` } })
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
        fireEvent.keyDown(input, { key: 'Enter' })
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
    })

    it('names the recipient without a settings link for someone who is not the hub owner', async () => {
        setup([newest], false, undefined, false)
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        expect(screen.queryByRole('link', { name: 'Change model' })).not.toBeInTheDocument()
    })

    it('warns that agy hooks see the history too, for agy only', async () => {
        const { getAiSearchAgents } = setup([newest])
        const ranker = (agent: 'agy' | 'codex') => ({
            configuredAgent: 'auto' as const, resolvedAgent: agent, resolvedModel: null,
            agents: [{ agent, available: true, machineId: 'm1' }]
        })
        getAiSearchAgents.mockResolvedValue(ranker('agy'))
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('agy hooks'))
        cleanup()

        setup([newest]).getAiSearchAgents.mockResolvedValue(ranker('codex'))
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('codex'))
        expect(screen.getByTestId('ai-search-disclosure')).not.toHaveTextContent('hooks')
    })

    it('says the chosen machine is offline and sends nothing', async () => {
        const { getAiSearchAgents } = setup([newest])
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'codex', resolvedAgent: null, resolvedModel: null, configuredMachineId: 'gone',
            agents: [{ agent: 'codex', available: false, reason: 'machine_unavailable' }]
        })
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('machine chosen for AI search is offline'))
        expect(screen.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/hapi/settings/general#ai-search')
        expect(screen.queryByTestId('ai-search-ready')).not.toBeInTheDocument()
    })

    it('says the provider settings are incomplete', async () => {
        const { getAiSearchAgents } = setup([newest])
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'auto', resolvedAgent: null, resolvedModel: null,
            agents: [{ agent: 'provider', available: false, reason: 'misconfigured' }]
        })
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('nothing will be sent'))
        expect(screen.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/hapi/settings/general#ai-search')
        expect(screen.queryByTestId('ai-search-ready')).not.toBeInTheDocument()
    })

    it('does not blame the provider settings when a pinned CLI is unavailable', async () => {
        const { getAiSearchAgents } = setup([newest])
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'pi', resolvedAgent: null, resolvedModel: null,
            agents: [
                { agent: 'provider', available: false, reason: 'misconfigured' },
                { agent: 'pi', available: false, reason: 'no_capable_runner' }
            ]
        })
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('No AI search ranker is available'))
    })

    it('does not submit until the recipient is known', async () => {
        const { aiSearchSessions, getAiSearchAgents } = setup([newest])
        getAiSearchAgents.mockImplementation(() => new Promise(() => {}))
        enterAiQuery()
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        expect(screen.getByTestId('session-list-ai-search-submit')).toBeDisabled()
        expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('Checking which ranker')
        expect(aiSearchSessions).not.toHaveBeenCalled()
    })

    it('shows the new recipient for review when the hub reports a changed ranker', async () => {
        const { aiSearchSessions, getAiSearchAgents } = setup([newest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        aiSearchSessions.mockRejectedValueOnce(new ApiError('changed', 409))
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'auto', resolvedAgent: 'pi', resolvedModel: 'other',
            agents: [{ agent: 'pi', available: true }]
        })
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('pi (other)'))
        expect(screen.getByRole('alert')).toHaveTextContent('nothing was sent')
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
    })

    it('stops naming a ranker that went offline until discovery finds one', async () => {
        const { aiSearchSessions, getAiSearchAgents } = setup([newest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        const pressEnter = () => fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        aiSearchSessions.mockRejectedValueOnce(new ApiError('ranker offline', 503))
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'auto', resolvedAgent: null, resolvedModel: null,
            agents: [{ agent: 'pi', available: false, reason: 'no_capable_runner' }]
        })
        pressEnter()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('No AI search ranker is available'))
        expect(screen.getByText('ranker offline')).toBeInTheDocument()

        // Finding a ranker again only names it; sending takes another submit.
        getAiSearchAgents.mockResolvedValue({
            configuredAgent: 'auto', resolvedAgent: 'pi', resolvedModel: 'other',
            agents: [{ agent: 'pi', available: true }]
        })
        pressEnter()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('pi (other)'))
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
        pressEnter()
        expect(aiSearchSessions).toHaveBeenCalledTimes(2)
    })

    it.each([409, 502, 503])('sends nothing while the ranker is rechecked after a %i', async (status) => {
        const { aiSearchSessions, getAiSearchAgents } = setup([newest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        const pressEnter = () => fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        aiSearchSessions.mockRejectedValueOnce(new ApiError('rejected', status))
        let answer!: (value: AiSearchAgentsResponse) => void
        getAiSearchAgents.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
        pressEnter()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('Checking which ranker'))
        expect(screen.getByTestId('session-list-ai-search-submit')).toBeDisabled()
        pressEnter()
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)

        answer({
            configuredAgent: 'auto', resolvedAgent: 'pi', resolvedModel: 'other',
            agents: [{ agent: 'pi', available: true }]
        })
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('pi (other)'))
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
        pressEnter()
        expect(aiSearchSessions).toHaveBeenCalledTimes(2)
    })

    it('does not keep naming the old recipient when the refresh fails', async () => {
        const { aiSearchSessions, getAiSearchAgents } = setup([newest])
        enterAiQuery()
        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent('small'))
        aiSearchSessions.mockRejectedValueOnce(new ApiError('settings unreadable', 503))
        getAiSearchAgents.mockRejectedValue(new ApiError('settings unreadable', 503))
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).not.toHaveTextContent('small'))
        expect(aiSearchSessions).toHaveBeenCalledTimes(1)
    })
})
