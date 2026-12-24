import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionList } from '../src/components/SessionList'
import { I18nProvider } from '../src/lib/i18n-context'
import { ToastProvider } from '../src/lib/toast-context'
import type { ApiClient } from '../src/api/client'
import type { SessionSummary } from '../src/types/api'
import '../src/index.css'

localStorage.setItem('hapi-pin-in-progress-sessions', 'true')
const initialSessions: SessionSummary[] = Array.from({ length: 40 }, (_, index) => ({
    id: `session-${index}`, active: false, thinking: false, activeAt: 0,
    updatedAt: 1000 - index, metadataVersion: 0, agentStateVersion: 0,
    todosUpdatedAt: 0, todoProgress: null, pendingRequestsCount: 0,
    pendingRequestKinds: [], pendingRequests: [], backgroundTaskCount: 0,
    futureScheduledMessageCount: 0, nextScheduledAt: null, model: null, effort: null,
    pinned: !new URLSearchParams(location.search).has('collapsed'),
    metadata: { path: `/project-${index}`, name: `Session ${index}`, flavor: 'codex' },
}))

if (new URLSearchParams(location.search).has('mixed')) {
    initialSessions.push({ ...initialSessions[0], id: 'companion', pinned: false })
}

declare global {
    interface Window {
        updateSession: (id: string, patch: Partial<SessionSummary>) => void
        changeAiRanker: (model: string) => Promise<void>
    }
}

const queryClient = new QueryClient()
let aiModel = 'first-model'
window.changeAiRanker = async (model) => {
    aiModel = model
    await queryClient.invalidateQueries()
}
// `?ai` adds an AI search that ranks every session.
const api = new URLSearchParams(location.search).has('ai') ? {
    getAiSearchAgents: async () => ({
        configuredAgent: 'auto', resolvedAgent: 'provider', resolvedModel: aiModel,
        agents: [{ agent: 'provider', available: true, endpointId: 'e1', endpointHost: 'llm.example' }],
    }),
    aiSearchSessions: async (query: string) => ({
        query, agent: 'provider', model: aiModel, machineId: 'hub', keywords: [],
        candidateCount: initialSessions.length, contentMatchCount: 0,
        results: initialSessions.map(session => ({ session, score: 0.5, reason: 'match' })),
    }),
} as unknown as ApiClient : null

function Fixture() {
    const [sessions, setSessions] = useState(initialSessions)
    window.updateSession = (id, patch) => setSessions(previous => previous.map(session =>
        session.id === id ? { ...session, ...patch } : session))
    return <div style={{ width: 360, height: 600, display: 'flex', flexDirection: 'column' }}>
        <SessionList sessions={sessions} onSelect={() => {}} onNewSession={() => {}}
            isLoading={false} renderHeader={false} api={api} />
    </div>
}

createRoot(document.getElementById('root')!).render(
    <React.StrictMode><QueryClientProvider client={queryClient}>
        <ToastProvider><I18nProvider><Fixture /></I18nProvider></ToastProvider>
    </QueryClientProvider></React.StrictMode>,
)
