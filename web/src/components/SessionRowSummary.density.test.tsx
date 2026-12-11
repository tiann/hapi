import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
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

    it('does not truncate the relative age', () => {
        render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false })} />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age.className).not.toContain('truncate')
        expect(age.className).toContain('shrink-0')
        expect(age.getAttribute('title') ?? '').toMatch(/Last activity/)
        expect(age).toHaveAttribute('data-time-referent', 'lastActivity')
    })

    it('labels stop time when a stopped row is ordered by it', () => {
        render(
            <I18nProvider>
                <SessionRowSummary
                    session={makeSummary({ active: false, thinking: false })}
                    showStoppedTime
                />
            </I18nProvider>
        )
        const age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'stoppedAt')
        expect(age.getAttribute('title') ?? '').toMatch(/Stopped/)
        expect(age.textContent ?? '').toMatch(/^stopped /)
        expect(age.textContent ?? '').toMatch(/23h/)
        expect(age.textContent ?? '').not.toMatch(/ago/)
    })

    it('keeps last-activity ages bare on an active row', () => {
        render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false, active: true })} />
            </I18nProvider>
        )
        expect(screen.getByTestId('session-row-age').textContent).toBe('23h')
    })

    it('names import age in the visible text when the import label would otherwise be bare', () => {
        render(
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
        const age = screen.getByTestId('session-row-age')
        expect(age).toHaveAttribute('data-time-referent', 'importedFromCodex')
        expect(age.textContent ?? '').toMatch(/^imported /)
    })

    it('hides the age while a turn is running unless unread', () => {
        const { rerender } = render(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: true, active: true })} />
            </I18nProvider>
        )
        expect(screen.queryByTestId('session-row-age')).toBeNull()

        rerender(
            <I18nProvider>
                <SessionRowSummary session={makeSummary({ thinking: false, active: true })} />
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
