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

describe('StatusBar permission chip', () => {
    it('shows the selected agy Auto while the session runs, also when agy itself is stopped', () => {
        renderStatus({ agentFlavor: 'agy', permissionMode: 'auto' })
        expect(screen.getByText('Auto')).toBeInTheDocument()
    })

    it('hides agy Auto in an inactive session, which resumes without it', () => {
        renderStatus({ active: false, agentFlavor: 'agy', permissionMode: 'auto' })
        expect(screen.queryByText('Auto')).toBeNull()
    })

    it('keeps a launchable mode visible in an inactive session', () => {
        renderStatus({ active: false, agentFlavor: 'claude', permissionMode: 'plan' })
        expect(screen.getByText('Plan Mode')).toBeInTheDocument()
    })

    it('keeps the default mode hidden for agy like other flavors', () => {
        renderStatus({ agentFlavor: 'agy', permissionMode: 'default' })
        expect(screen.queryByText('Default')).toBeNull()
    })
})
