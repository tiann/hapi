import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { ReconnectingBanner } from './ReconnectingBanner'

describe('ReconnectingBanner', () => {
    it('shows whenever the hub SSE connection is reconnecting', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting reason="error" /></I18nProvider>)

        expect(screen.getByText(/reconnecting/i)).toBeInTheDocument()
    })

    it('offers an action instead of the spinner', () => {
        const { container } = render(
            <I18nProvider><ReconnectingBanner isReconnecting message="Redirected" action={<button>Open hub</button>} /></I18nProvider>
        )

        expect(screen.getByText('Redirected')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Open hub' })).toBeInTheDocument()
        expect(container.querySelector('svg')).toBeNull()
    })

    it('stays hidden while connected', () => {
        render(<I18nProvider><ReconnectingBanner isReconnecting={false} /></I18nProvider>)

        expect(screen.queryByText(/reconnecting/i)).toBeNull()
    })
})
