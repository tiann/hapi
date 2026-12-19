import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { StatusBar } from './StatusBar'

function renderStatus(props: Partial<Parameters<typeof StatusBar>[0]> = {}) {
    render(
        <I18nProvider>
            <StatusBar active thinking={false} agentState={{ requests: {} }} {...props} />
        </I18nProvider>
    )
}

describe('StatusBar permission chip availability', () => {
    it('hides the agy Auto chip until the session advertises it', () => {
        renderStatus({ agentFlavor: 'agy', permissionMode: 'auto' })
        expect(screen.queryByText('Auto')).toBeNull()
    })

    it('shows the agy Auto chip once the CLI publishes the advertised modes', () => {
        renderStatus({ agentFlavor: 'agy', permissionMode: 'auto', agyAvailableModes: ['default', 'auto'] })
        expect(screen.getByText('Auto')).toBeInTheDocument()
    })

    it('keeps the default mode hidden for agy like other flavors', () => {
        renderStatus({ agentFlavor: 'agy', permissionMode: 'default', agyAvailableModes: ['default', 'auto'] })
        expect(screen.queryByText('Default')).toBeNull()
    })
})
