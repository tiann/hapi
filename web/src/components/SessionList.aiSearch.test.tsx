import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { ToastProvider } from '@/lib/toast-context'
import { SessionList } from './SessionList'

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

function setup(sessions: SessionSummary[], usesTitleProvider = false) {
    const aiSearchSessions = vi.fn(async () => ({
        query: 'race', agent: 'provider', model: 'small', machineId: 'hub', keywords: [],
        candidateCount: 3, contentMatchCount: 0,
        results: [oldest, newest, middle].map((session, index) => ({ session, score: 0.9 - index / 10, reason: 'match' }))
    }))
    const getAiSearchAgents = vi.fn(async () => ({
        configuredAgent: 'auto', resolvedAgent: 'provider', resolvedModel: 'small',
        agents: [{ agent: 'provider', available: true, ...(usesTitleProvider ? { usesTitleProvider } : {}) }]
    }))
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ToastProvider><I18nProvider>
                <SessionList
                    sessions={sessions}
                    selectedSessionId={null}
                    onSelect={vi.fn()}
                    onNewSession={vi.fn()}
                    onRefresh={vi.fn()}
                    isLoading={false}
                    renderHeader={false}
                    api={{ aiSearchSessions, getAiSearchAgents } as unknown as ApiClient}
                />
            </I18nProvider></ToastProvider>
        </QueryClientProvider>
    )
    return { aiSearchSessions }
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
        fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' })

        await waitFor(() => expect(screen.getByText('Oldest work')).toBeInTheDocument())
        const text = document.body.textContent ?? ''
        // beta holds the top hit, so it leads; inside it the top hit leads too.
        expect(text.indexOf('Oldest work')).toBeLessThan(text.indexOf('Middle work'))
        expect(text.indexOf('Oldest work')).toBeLessThan(text.indexOf('Newest work'))
        expect(aiSearchSessions).toHaveBeenCalledWith('race', expect.objectContaining({
            sessionIds: expect.arrayContaining(['newest', 'middle', 'oldest'])
        }))
    })

    it('names the title provider as recipient before anything is submitted', async () => {
        const { aiSearchSessions } = setup([newest], true)
        enterAiQuery()

        await waitFor(() => expect(screen.getByTestId('ai-search-disclosure')).toHaveTextContent(
            "sends candidate titles, summaries, and message snippets to the hub's title provider (small)"
        ))
        expect(aiSearchSessions).not.toHaveBeenCalled()
    })
})
