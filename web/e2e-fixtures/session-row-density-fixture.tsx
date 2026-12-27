import React from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '../src/api/client'
import { SessionList } from '../src/components/SessionList'
import { SessionRowSummary } from '../src/components/SessionRowSummary'
import { I18nProvider } from '../src/lib/i18n-context'
import { ToastProvider } from '../src/lib/toast-context'
import type { SessionSummary } from '../src/types/api'
import '../src/index.css'

/**
 * Narrow-sidebar geometry for session-row density (#2866 / #2891).
 *
 * The unit suite can assert labels and classes; this fixture exists so a
 * browser can measure clip, overlap, and Archive/PR hit boxes at 280px.
 */
const NOW = Date.now()
const lang = new URLSearchParams(location.search).get('lang')
if (lang) localStorage.setItem('hapi-lang', lang)
localStorage.setItem('hapi.fue.v1.session-list-view-menu', '1')
// Extended status: permission + schedule HoverTooltips (the #2891 keyboard case).
localStorage.setItem('hapi-session-list-status-mode', 'detailed')

const prRef = {
    kind: 'github_pr' as const,
    repo: 'tiann/hapi',
    number: 123456,
    url: 'https://github.com/tiann/hapi/pull/123456',
    role: 'primary' as const,
    source: 'user' as const,
    linkedAt: 1,
}

function base(partial: Partial<SessionSummary> & { id: string; name: string; path?: string }): SessionSummary {
    const { id, name, path = '/work/density/member', ...rest } = partial
    return {
        id,
        active: false,
        thinking: false,
        activeAt: NOW - 10 * 24 * 60 * 60_000,
        updatedAt: NOW - 10 * 24 * 60 * 60_000,
        metadata: {
            path,
            name,
            flavor: 'codex',
            externalRefs: [prRef],
        },
        metadataVersion: 0,
        agentStateVersion: 0,
        todosUpdatedAt: 0,
        todoProgress: null,
        pendingRequestsCount: 0,
        pendingRequestKinds: [],
        pendingRequests: [],
        backgroundTaskCount: 0,
        futureScheduledMessageCount: 0,
        nextScheduledAt: null,
        attachedJob: null,
        attachedJobUpdatedAt: 0,
        model: null,
        effort: null,
        contentRevision: 1,
        ...rest,
    }
}

const leader = base({
    id: 'density-leader',
    name: 'Release leader with a deliberately long title',
    path: '/work/density',
    active: true,
    thinking: false,
    pinned: true,
    updatedAt: NOW - 3 * 60 * 60_000,
    activeAt: NOW - 3 * 60 * 60_000,
    todoProgress: { completed: 12, total: 120 },
    pendingRequestsCount: 1,
    pendingRequestKinds: ['permission'],
    pendingRequests: [{ id: 'r-perm', kind: 'permission', tool: 'Bash', since: NOW - 60_000 }],
    futureScheduledMessageCount: 1,
    nextScheduledAt: NOW + 60 * 60_000,
})

const stoppedMember = base({
    id: 'density-stopped-member',
    name: 'Stopped member title that must stay readable on a narrow indented row',
    active: false,
    thinking: false,
    activeAt: NOW - 10 * 24 * 60 * 60_000,
    updatedAt: NOW - 10 * 24 * 60 * 60_000,
    contentRevision: 2,
    readState: { readRevision: 0, version: 0, manualUnread: false },
    futureScheduledMessageCount: 1,
    nextScheduledAt: NOW + 60 * 60_000,
    todoProgress: { completed: 12, total: 120 },
    metadata: {
        path: '/work/density/member',
        name: 'Stopped member title that must stay readable on a narrow indented row',
        flavor: 'codex',
        externalRefs: [prRef],
        groupLeaderId: 'density-leader',
    },
})

// Prior-year absolute stamp: the age column must stay MM/DD (no YYYY) so
// "import …" still fits the 42% budget on a 280px indented member at 130%.
const priorYearImportAt = new Date(2025, 11, 4, 12, 0, 0).getTime()

const importedMember = base({
    id: 'density-imported-member',
    name: 'Imported Codex member that shows a compact import age',
    active: true,
    thinking: false,
    updatedAt: priorYearImportAt,
    metadata: {
        path: '/work/density/import',
        name: 'Imported Codex member that shows a compact import age',
        flavor: 'codex',
        codexImportedAt: priorYearImportAt,
        externalRefs: [prRef],
        groupLeaderId: 'density-leader',
    },
})

const freshImport = base({
    id: 'density-fresh-import',
    name: 'Fresh Codex import must leave title space',
    path: '/work/density/fresh',
    active: true,
    thinking: false,
    updatedAt: NOW - 10_000,
    metadata: {
        path: '/work/density/fresh',
        name: 'Fresh Codex import must leave title space',
        flavor: 'codex',
        codexImportedAt: NOW - 10_000,
    },
})

// Schedule-only: clock is the rightmost meta icon (no permission, todos, or PR).
const scheduleOnly = base({
    id: 'density-schedule-only',
    name: 'Scheduled session with no todos or PR chip',
    path: '/work/density/schedule',
    active: true,
    thinking: false,
    updatedAt: NOW - 2 * 60 * 60_000,
    activeAt: NOW - 2 * 60 * 60_000,
    futureScheduledMessageCount: 1,
    nextScheduledAt: NOW + 60 * 60_000,
    metadata: {
        path: '/work/density/schedule',
        name: 'Scheduled session with no todos or PR chip',
        flavor: 'codex',
    },
})

const thinkingRead = base({
    id: 'density-thinking-read',
    name: 'Thinking session that stays aged after read',
    path: '/work/density/thinking',
    active: true,
    thinking: true,
    updatedAt: NOW - 23 * 60 * 60_000,
    activeAt: NOW - 23 * 60 * 60_000,
    readState: { readRevision: 1, version: 0, manualUnread: false },
    contentRevision: 1,
    metadata: {
        path: '/work/density/thinking',
        name: 'Thinking session that stays aged after read',
        flavor: 'claude',
    },
})

const sessions = [leader, stoppedMember, importedMember, thinkingRead, freshImport, scheduleOnly]

const api = {
    getFeatures: async () => ({
        githubPrAwareness: { enabled: true, source: 'default' as const },
        prChipDisplay: undefined,
    }),
} as unknown as ApiClient

function Fixture() {
    return (
        <div data-testid="density-shell" style={{ width: 280, height: '100vh', display: 'flex', flexDirection: 'column' }}>
            <SessionList
                sessions={sessions}
                selectedSessionId={null}
                onSelect={() => {}}
                onNewSession={() => {}}
                onRefresh={() => {}}
                isLoading={false}
                renderHeader={false}
                api={api}
            />
            {/* Composer mention preview is outside .session-list-row; keep a
                second mount so cqw/min-width regressions stay measurable. */}
            <div
                data-testid="density-mention-preview"
                style={{ width: 320, marginTop: 16, padding: 8, border: '1px solid #444' }}
            >
                <SessionRowSummary
                    session={importedMember}
                    showPath
                    githubPrAwarenessEnabled
                    showPrChip
                />
            </div>
        </div>
    )
}

createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ToastProvider>
                <I18nProvider>
                    <Fixture />
                </I18nProvider>
            </ToastProvider>
        </QueryClientProvider>
    </React.StrictMode>,
)
