import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionSummary } from '@/types/api'
import { I18nProvider } from '@/lib/i18n-context'
import { SessionRowSummary } from './SessionRowSummary'

afterEach(() => cleanup())

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
    return {
        id: 'density-demo',
        active: true,
        thinking: false,
        activeAt: 0,
        updatedAt: Date.now() - 23 * 60 * 60_000,
        metadata: { path: '/demo/status', name: 'upstream issue/pr discovery with a long title', flavor: 'claude' },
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
        contentRevision: overrides.updatedAt ?? 0,
        ...overrides
    }
}

describe('SessionRowSummary density', () => {
    it('gives the title the first line', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary()} />
            </I18nProvider>
        )
        const header = container.querySelector('.session-row-header')
        expect(header?.className).toContain('flex-nowrap')
        expect(header?.querySelector('.session-row-title-cluster')).not.toBeNull()
        const title = screen.getByTestId('session-row-title')
        expect(title.className).toContain('session-row-title')
        expect(title.className).toContain('min-w-0')
        expect(title.className).toContain('truncate')
    })

    it('keeps the full age label untruncated so the title yields first', () => {
        render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false })} />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age.className).toContain('whitespace-nowrap')
        expect(age.getAttribute('title') ?? '').toMatch(/Last activity/)
        expect(age).toHaveAttribute('data-time-referent', 'lastActivity')
        expect(age.parentElement?.className ?? '').toContain('shrink-0')
        expect(age.textContent ?? '').toMatch(/\S/)
    })

    it('keeps stop and import ages fully visible including the date stamp', () => {
        const stoppedAt = Date.now() - 10 * 24 * 60 * 60_000
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        active: false,
                        thinking: false,
                        activeAt: stoppedAt,
                        updatedAt: stoppedAt,
                    })}
                    showStoppedTime
                />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age.textContent ?? '').toMatch(/^stop \d{2}\/\d{2}/)
        expect(age.className).toContain('whitespace-nowrap')
    })

    it('labels stop time when a stopped row is ordered by it', () => {
        const stoppedAt = Date.now() - 23 * 60 * 60_000
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        active: false,
                        thinking: false,
                        activeAt: stoppedAt,
                        updatedAt: stoppedAt,
                    })}
                    showStoppedTime
                />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'stoppedAt')
        expect(age.getAttribute('title') ?? '').toMatch(/Stopped/)
        expect(age.textContent ?? '').toMatch(/^stop /)
        expect(age.textContent ?? '').toMatch(/23h/)
        expect(age.textContent ?? '').not.toMatch(/ago/)
    })

    it('labels a post-stop update as last activity, not stop time', () => {
        const stoppedAt = Date.now() - 6 * 60 * 60_000
        const updatedAt = Date.now() - 5 * 60_000
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        active: false,
                        thinking: false,
                        activeAt: stoppedAt,
                        updatedAt,
                    })}
                    showStoppedTime
                />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'lastActivity')
        expect(age.textContent ?? '').toMatch(/^5m$/)
        expect(age.textContent ?? '').not.toMatch(/stop/)
        expect(age.getAttribute('title') ?? '').toMatch(/Last activity/)
    })

    it('does not label a never-connected inactive row as stopped', () => {
        const createdAt = Date.now() - 30_000
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        active: false,
                        thinking: false,
                        createdAt,
                        activeAt: createdAt,
                        updatedAt: createdAt,
                        metadata: {
                            path: '/demo/imported-pi',
                            name: 'fresh Pi import',
                            flavor: 'pi',
                        },
                    })}
                    showStoppedTime
                />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'lastActivity')
        expect(age.textContent ?? '').not.toMatch(/stop/)
    })

    it('exposes the full ordinary path as a native title when truncated', () => {
        const path = '/work/coding/hapi/worktrees/very-long-ordinary-path-that-truncates'
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        metadata: { path, name: 'ordinary path row', flavor: 'claude' },
                    })}
                    showPath
                />
            </I18nProvider>
        )
        const pathEl = container.querySelector('.session-row-meta .truncate')
        expect(pathEl?.getAttribute('title')).toBe(path)
    })

    it('keeps last-activity ages bare on an active row', () => {
        render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false, active: true })} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-row-age').textContent).toBe('23h')
    })

    it('names recent and absolute import ages with compact labels', () => {
        const { rerender } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        metadata: {
                            path: '/demo/status',
                            name: 'upstream issue/pr discovery with a long title',
                            flavor: 'codex',
                            codexImportedAt: Date.now() - 3 * 60 * 60_000,
                        },
                    })}
                />
            </I18nProvider>
        )
        let age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'importedFromCodex')
        expect(age.textContent ?? '').toMatch(/^import /)

        vi.useFakeTimers()
        vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0))
        try {
            rerender(
                <I18nProvider>
                    <SessionRowSummary
                        session={makeSummary({
                            thinking: false,
                            metadata: {
                                path: '/demo/status',
                                name: 'upstream issue/pr discovery with a long title',
                                flavor: 'codex',
                                codexImportedAt: Date.now() - 20 * 24 * 60 * 60_000,
                            },
                        })}
                    />
                </I18nProvider>
            )
            age = screen.getByTestId('session-row-age')
            expect(age).toHaveAttribute('data-time-referent', 'importedFromCodex')
            expect(age.textContent ?? '').toMatch(/^import \d{2}\/\d{2}$/)
            expect(age.getAttribute('title') ?? '').toMatch(/Imported from Codex/i)
        } finally {
            vi.useRealTimers()
        }
    })

    it('lets a blocked badge truncate while the todo count keeps its digits', () => {
        const since = Date.now() - 60_000
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        pendingRequestsCount: 1,
                        pendingRequestKinds: ['permission'],
                        pendingRequests: [{
                            id: 'r-perm',
                            kind: 'permission',
                            tool: 'Bash',
                            since,
                        }],
                        todoProgress: { completed: 12, total: 120 },
                    })}
                />
            </I18nProvider>
        )
        const badge = screen.getByTestId('session-blocked-chip')
        expect(badge.className).toContain('truncate')
        expect(badge.className).toContain('min-w-0')
        expect(badge.className).not.toContain('shrink-0')
        const metaTrail = container.querySelector('.session-row-meta .ml-auto')
        expect(metaTrail?.className ?? '').toContain('min-w-0')
        // No overflow-hidden on the trail — that clips permission/schedule tips.
        expect(metaTrail?.className ?? '').not.toContain('overflow-hidden')
        expect(metaTrail?.textContent ?? '').toContain('12/120')
        const todo = Array.from(metaTrail?.querySelectorAll('span') ?? []).find((el) =>
            (el.textContent ?? '').includes('12/120')
        )
        expect(todo?.className ?? '').toMatch(/truncate/)
    })

    it('puts permission and schedule detail in one keyboard bubble, hover clock at the end', () => {
        const since = Date.now() - 60_000
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        pendingRequestsCount: 1,
                        pendingRequestKinds: ['permission'],
                        pendingRequests: [{
                            id: 'r-perm',
                            kind: 'permission',
                            tool: 'Bash',
                            since,
                        }],
                        futureScheduledMessageCount: 1,
                        nextScheduledAt: Date.now() + 60 * 60_000,
                    })}
                    nestedTooltips
                />
            </I18nProvider>
        )
        const tips = Array.from(container.querySelectorAll('[role="tooltip"]'))
        const combined = tips.find((el) => (el.id ?? '').includes('combined'))
        expect(combined).toBeTruthy()
        expect(combined!.textContent ?? '').toMatch(/Bash/)
        expect(combined!.textContent ?? '').toMatch(/Fires /)
        expect(combined!.textContent ?? '').not.toMatch(/Scheduled message pending/i)
        expect(combined!.textContent ?? '').not.toMatch(/Approve:/)
        expect(combined!.className).toContain('left-1')
        expect(combined!.className).toContain('right-1')
        expect(combined!.className).toContain('top-full')
        expect(combined!.className).toContain('group-focus-visible/session-row:visible')
        expect(combined!.className).not.toContain('group-hover/hover-tooltip:visible')

        const scheduleHover = tips.find((el) =>
            (el.id ?? '').includes('schedule') && !(el.id ?? '').includes('combined')
        )
        expect(scheduleHover).toBeTruthy()
        expect(scheduleHover!.textContent ?? '').toMatch(/Fires /)
        expect(scheduleHover!.textContent ?? '').not.toMatch(/Scheduled message pending/i)
        expect(scheduleHover!.className).toContain('right-0')
        expect(scheduleHover!.className).not.toContain('group-focus-visible/session-row:visible')
    })

    it('keeps blocked-since on the blocked chip title', () => {
        const since = Date.now() - 60_000
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        pendingRequestsCount: 1,
                        pendingRequestKinds: ['permission'],
                        pendingRequests: [{
                            id: 'r-perm',
                            kind: 'permission',
                            tool: 'Bash',
                            since,
                        }],
                    })}
                />
            </I18nProvider>
        )
        const badge = screen.getByTestId('session-blocked-chip')
        expect(badge.getAttribute('title') ?? '').toMatch(/Blocked since/i)
        expect(badge.getAttribute('aria-label') ?? '').toMatch(/Blocked since/i)
    })

    it('opens a schedule-only tooltip to the end so the list viewport does not clip it', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        futureScheduledMessageCount: 1,
                        nextScheduledAt: Date.now() + 60 * 60_000,
                    })}
                    nestedTooltips
                />
            </I18nProvider>
        )
        const scheduleTip = Array.from(container.querySelectorAll('[role="tooltip"]')).find((el) =>
            (el.textContent ?? '').toLowerCase().includes('sched')
            || (el.id ?? '').includes('schedule')
        )
        expect(scheduleTip).toBeTruthy()
        expect(scheduleTip!.className).toContain('right-0')
        expect(scheduleTip!.className).not.toContain('left-0')
    })

    it('keeps the age while a turn is running after the row is read', () => {
        render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: true, active: true })} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-row-age')).toBeInTheDocument()
    })

    it('keeps todos on the metadata line, with age on the title line', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        todoProgress: { completed: 0, total: 1 },
                    })}
                />
            </I18nProvider>
        )
        const meta = container.querySelector('.session-row-meta')
        expect(meta).not.toBeNull()
        expect(meta).toHaveAttribute('data-parent-affordance-rem', '1.75')
        expect(meta?.querySelector('[data-testid="session-row-age"]')).toBeNull()
        expect(meta?.textContent ?? '').toContain('0/1')
        expect(container.querySelector('.session-row-header [data-testid="session-row-age"]')).not.toBeNull()
    })

    it('omits the metadata line when it would be empty', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary()} showPath={false} />
            </I18nProvider>
        )
        expect(container.querySelector('.session-row-header')).not.toBeNull()
        expect(container.querySelector('.session-row-meta')).toBeNull()
    })

    it.each<[string, Partial<SessionSummary>]>([
        ['todos', { todoProgress: { completed: 0, total: 1 } }],
        ['a pending request', { pendingRequestsCount: 1, pendingRequestKinds: ['permission'] }],
        ['a scheduled message', { futureScheduledMessageCount: 1, nextScheduledAt: Date.now() + 60_000 }],
    ])('keeps the metadata line for %s without a path', (_, overrides) => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary(overrides)} showPath={false} />
            </I18nProvider>
        )
        expect(container.querySelector('.session-row-meta')?.textContent || container.querySelector('.session-row-meta svg')).toBeTruthy()
    })

    it('keeps the metadata line under a PR chip that the list draws itself', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        metadata: {
                            path: '/demo/status',
                            name: 'demo',
                            flavor: 'claude',
                            externalRefs: [{
                                kind: 'github_pr',
                                repo: 'tiann/hapi',
                                number: 1,
                                url: 'https://github.com/tiann/hapi/pull/1',
                                role: 'primary',
                                source: 'user',
                                linkedAt: 1,
                            }],
                        },
                    })}
                    showPath={false}
                    githubPrAwarenessEnabled
                    showPrChip={false}
                />
            </I18nProvider>
        )
        expect(container.querySelector('.session-row-meta')).not.toBeNull()
    })

    it('keeps metadata on the second line above the job meter and search excerpt', () => {
        const { container } = render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        thinking: false,
                        attachedJob: {
                            key: 'batch',
                            label: 'import batch',
                            status: 'running',
                            heartbeatAt: Date.now(),
                            startedAt: Date.now() - 60_000,
                            updatedAt: Date.now(),
                        },
                        attachedJobUpdatedAt: Date.now(),
                    })}
                    contentSnippet="matched search text"
                />
            </I18nProvider>
        )
        const header = container.querySelector('.session-row-header')
        const meta = container.querySelector('.session-row-meta')
        const job = container.querySelector('[data-testid="attached-job-progress-bar"]')
        const excerpt = container.querySelector('.line-clamp-2')
        expect(header && meta && job && excerpt).toBeTruthy()
        expect(header!.compareDocumentPosition(meta!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(meta!.compareDocumentPosition(job!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(job!.compareDocumentPosition(excerpt!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })

    it('still shows incomplete todo progress', () => {
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({
                        todoProgress: { completed: 0, total: 1 }
                    })}
                />
            </I18nProvider>
        )
        expect(screen.getByText('0/1')).toBeInTheDocument()
    })
})
