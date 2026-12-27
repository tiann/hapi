import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { AiSearchAgentsResponse } from '@hapi/protocol'
import { I18nProvider } from '@/lib/i18n-context'
import { AiSearchMachineSetting } from './AiSearchMachineSetting'

const discovery: AiSearchAgentsResponse = {
    configuredAgent: 'codex',
    resolvedAgent: 'codex',
    agents: [{ agent: 'codex', available: true, machineId: 'm2' }],
    machines: [
        { machineId: 'm1', agents: ['claude'] },
        { machineId: 'm2', agents: ['claude', 'codex'] },
        { machineId: 'm3', agents: ['codex'] }
    ]
}

function renderSetting(overrides: Partial<Parameters<typeof AiSearchMachineSetting>[0]> = {}) {
    const onChange = vi.fn()
    const view = render(
        <I18nProvider>
            <AiSearchMachineSetting
                configuredAgent="codex"
                discovery={discovery}
                configuredMachineId={null}
                machineLabelsById={{ m1: 'Desktop', m2: 'Server', m3: 'Laptop', offline: 'Old PC' }}
                disabled={false}
                onChange={onChange}
                {...overrides}
            />
        </I18nProvider>
    )
    return { ...view, onChange, labels: () => screen.getAllByRole('option').map((option) => option.textContent) }
}

describe('AiSearchMachineSetting', () => {
    it('offers the machines that have the chosen agent and names what Auto uses', () => {
        const { labels, onChange } = renderSetting()
        expect(labels()).toEqual(['Auto (Server)', 'Laptop', 'Server'])
        fireEvent.change(screen.getByTestId('ai-search-machine'), { target: { value: 'm3' } })
        expect(onChange).toHaveBeenCalledWith('m3')
    })

    it('keeps an offline choice visible and lets the owner go back to Auto', () => {
        const { labels, onChange } = renderSetting({
            configuredMachineId: 'offline',
            discovery: { ...discovery, resolvedAgent: null, agents: [], machines: [] }
        })
        expect(labels()).toEqual(['Auto', 'Old PC (unavailable)'])
        expect(screen.getByTestId('ai-search-machine')).toHaveValue('offline')
        fireEvent.change(screen.getByTestId('ai-search-machine'), { target: { value: '' } })
        expect(onChange).toHaveBeenCalledWith(null)
    })

    it('hides while the hub provider ranks, unless a machine is chosen', () => {
        const provider = { ...discovery, resolvedAgent: 'provider' as const }
        const hidden = renderSetting({ configuredAgent: 'auto', discovery: provider })
        expect(hidden.container).toBeEmptyDOMElement()
        renderSetting({ configuredAgent: 'provider', discovery: provider, configuredMachineId: 'm1' })
        expect(screen.getByTestId('ai-search-machine')).toHaveValue('m1')
    })

    it('tells machines with the same name apart', () => {
        const { labels } = renderSetting({ machineLabelsById: { m2: 'Server', m3: 'Server' } })
        expect(labels()).toEqual(['Auto (Server m2)', 'Server m2', 'Server m3'])
    })
})
