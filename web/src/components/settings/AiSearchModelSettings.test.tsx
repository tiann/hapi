import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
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

    it('shows the configured hub provider model when provider is selected', () => {
        renderPicker({ configuredAgent: 'provider', resolvedAgent: 'provider' })

        expect(screen.getByTestId('ai-search-model-provider')).toHaveTextContent('gpt-fast')
        expect(screen.queryByTestId('ai-search-model-claude')).not.toBeInTheDocument()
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
