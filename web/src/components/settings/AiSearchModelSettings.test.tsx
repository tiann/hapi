import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { AiSearchModelSettings } from './AiSearchModelSettings'

function renderPicker(overrides: Partial<Parameters<typeof AiSearchModelSettings>[0]> = {}) {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } }
    })
    return render(
        <QueryClientProvider client={queryClient}>
            <I18nProvider>
                <AiSearchModelSettings
                    api={null}
                    configuredAgent="pi"
                    resolvedAgent="claude"
                    agents={[
                        { agent: 'provider', available: true, model: 'gpt-fast' },
                        { agent: 'claude', available: true, machineId: 'm1' },
                        { agent: 'pi', available: true, machineId: 'm1' }
                    ]}
                    models={{ claude: 'sonnet', pi: 'openai/gpt-5-mini' }}
                    disabled={false}
                    onChangeModel={vi.fn()}
                    {...overrides}
                />
            </I18nProvider>
        </QueryClientProvider>
    )
}

describe('AiSearchModelSettings', () => {
    it('renders only the selected agent model dropdown', () => {
        renderPicker({ configuredAgent: 'pi' })

        expect(screen.getByTestId('ai-search-model-pi')).toBeInTheDocument()
        expect(screen.queryByTestId('ai-search-model-claude')).not.toBeInTheDocument()
        expect(screen.getByTestId('ai-search-model-pi')).toHaveValue('openai/gpt-5-mini')
    })

    it('lists the Pi models the isolated ranker can use', async () => {
        const getMachinePiModels = vi.fn(async () => ({
            success: true,
            availableModels: [{ provider: 'openai', modelId: 'gpt-5-mini' }]
        }))
        renderPicker({ api: { getMachinePiModels } as unknown as ApiClient, models: {} })

        expect(await screen.findByRole('option', { name: 'openai/gpt-5-mini' })).toBeInTheDocument()
        expect(getMachinePiModels).toHaveBeenCalledWith('m1', { isolated: true })
    })

    it('overrides and clears the hub provider model', () => {
        const onChangeModel = vi.fn()
        renderPicker({ configuredAgent: 'provider', models: { provider: 'old-model' }, onChangeModel })
        const input = screen.getByTestId('ai-search-model-provider')
        expect(input).toHaveValue('old-model')

        fireEvent.change(input, { target: { value: 'bad name' } })
        fireEvent.blur(input)
        expect(onChangeModel).not.toHaveBeenCalled()
        expect(input).toHaveValue('old-model')

        fireEvent.change(input, { target: { value: ' new-model ' } })
        fireEvent.blur(input)
        expect(onChangeModel).toHaveBeenLastCalledWith('provider', 'new-model')
        fireEvent.change(input, { target: { value: '' } })
        fireEvent.blur(input)
        expect(onChangeModel).toHaveBeenLastCalledWith('provider', '')
    })

    it('shows the environment model of the hub provider when nothing overrides it', () => {
        renderPicker({ configuredAgent: 'provider', resolvedAgent: 'provider' })

        expect(screen.getByTestId('ai-search-model-provider')).toHaveAttribute('placeholder', 'gpt-fast')
        expect(screen.queryByTestId('ai-search-model-claude')).not.toBeInTheDocument()
    })

    it('lists codex and agy models from the machine that ranks', async () => {
        const api = {
            getMachineCodexModels: vi.fn(async () => ({ success: true, models: [{ id: 'gpt-fast', displayName: 'GPT Fast', isDefault: true }] })),
            getMachineAgyModels: vi.fn(async () => ({ success: true, availableModels: [{ modelId: 'gemini-low', name: 'Gemini (Low)' }] }))
        }
        const agents = [
            { agent: 'codex' as const, available: true, machineId: 'm2' },
            { agent: 'agy' as const, available: true, machineId: 'm3' }
        ]
        const props = { api: api as unknown as ApiClient, agents, models: {} }
        renderPicker({ ...props, configuredAgent: 'codex' })
        expect(await screen.findByRole('option', { name: 'GPT Fast' })).toHaveValue('gpt-fast')
        expect(api.getMachineCodexModels).toHaveBeenCalledWith('m2', { isolated: true })
        expect(api.getMachineAgyModels).not.toHaveBeenCalled()

        renderPicker({ ...props, configuredAgent: 'agy' })
        expect(await screen.findByRole('option', { name: 'Gemini (Low)' })).toHaveValue('gemini-low')
        expect(api.getMachineAgyModels).toHaveBeenCalledWith('m3', { refresh: false })
    })

    it('follows the resolved agent when configuredAgent is auto', () => {
        const onChangeModel = vi.fn()
        renderPicker({
            configuredAgent: 'auto',
            resolvedAgent: 'claude',
            onChangeModel
        })

        const select = screen.getByTestId('ai-search-model-claude')
        expect(select).toHaveValue('sonnet')
        expect(screen.queryByTestId('ai-search-model-pi')).not.toBeInTheDocument()
        fireEvent.change(select, { target: { value: '' } })
        expect(onChangeModel).toHaveBeenCalledWith('claude', '')
    })

    it('renders nothing when no active agent is resolved in auto mode', () => {
        const { container } = renderPicker({
            configuredAgent: 'auto',
            resolvedAgent: null
        })
        expect(container).toBeEmptyDOMElement()
    })
})
