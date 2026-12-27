import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { PasskeySummary } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import { PasskeyRow } from './PasskeySettings'

afterEach(() => {
    cleanup()
    vi.useRealTimers()
})

function passkey(overrides: Partial<PasskeySummary> = {}): PasskeySummary {
    return {
        id: 'pk-1',
        name: 'My key',
        rpId: 'hapi.example',
        createdAt: new Date('2026-01-01T00:00:00Z').getTime(),
        lastUsedAt: null,
        valid: true,
        ...overrides,
    }
}

describe('PasskeyRow', () => {
    it('keeps the calendar date visible alongside the relative last-used label', () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-20T00:00:00Z'))
        const lastUsedAt = new Date('2026-09-21T00:00:00Z').getTime()

        const { container } = render(
            <I18nProvider>
                <ul>
                    <PasskeyRow passkey={passkey({ lastUsedAt })} onDelete={vi.fn()} deleting={false} />
                </ul>
            </I18nProvider>
        )

        const expectedDate = new Intl.DateTimeFormat('en-CA').format(new Date(lastUsedAt)).replaceAll('-', '/')
        expect(container.textContent).toContain(expectedDate)
    })

    it('does not duplicate the date once formatRelativeTime itself falls back to an absolute date', () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-20T00:00:00Z'))
        const lastUsedAt = new Date('2025-01-15T00:00:00Z').getTime()

        const { container } = render(
            <I18nProvider>
                <ul>
                    <PasskeyRow passkey={passkey({ lastUsedAt })} onDelete={vi.fn()} deleting={false} />
                </ul>
            </I18nProvider>
        )

        const expectedDate = new Intl.DateTimeFormat('en-CA').format(new Date(lastUsedAt)).replaceAll('-', '/')
        const occurrences = container.textContent?.split(expectedDate).length ?? 1
        expect(occurrences - 1).toBe(1)
        expect(container.textContent).not.toContain(`${expectedDate} (${expectedDate})`)
    })

    it('renders last-used on its own line, not sharing a truncated line with rpId/created', () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-20T00:00:00Z'))
        const lastUsedAt = new Date('2026-09-21T00:00:00Z').getTime()

        render(
            <I18nProvider>
                <ul>
                    <PasskeyRow passkey={passkey({ lastUsedAt })} onDelete={vi.fn()} deleting={false} />
                </ul>
            </I18nProvider>
        )

        const rpIdLine = screen.getByText(/hapi\.example/)
        expect(rpIdLine.textContent).not.toMatch(/last used/i)
        const lastUsedLine = screen.getByText(/last used/i)
        expect(lastUsedLine).not.toBe(rpIdLine)
    })

    it('lets the last-used line wrap instead of truncating with an ellipsis', () => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-20T00:00:00Z'))
        const lastUsedAt = new Date('2026-09-21T00:00:00Z').getTime()

        render(
            <I18nProvider>
                <ul>
                    <PasskeyRow passkey={passkey({ lastUsedAt })} onDelete={vi.fn()} deleting={false} />
                </ul>
            </I18nProvider>
        )

        const lastUsedLine = screen.getByText(/last used/i)
        expect(lastUsedLine.className).toContain('break-words')
        expect(lastUsedLine.className).not.toContain('truncate')
    })

    it('shows no last-used segment when the passkey has never been used', () => {
        render(
            <I18nProvider>
                <ul>
                    <PasskeyRow passkey={passkey({ lastUsedAt: null })} onDelete={vi.fn()} deleting={false} />
                </ul>
            </I18nProvider>
        )

        expect(screen.queryByText(/last used/i)).not.toBeInTheDocument()
    })
})
