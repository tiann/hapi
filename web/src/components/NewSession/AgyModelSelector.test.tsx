import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@/lib/i18n-context'
import { AgyModelSelector } from './AgyModelSelector'

afterEach(cleanup)

function renderSelector(overrides: Partial<Parameters<typeof AgyModelSelector>[0]> = {}) {
    render(
        <I18nProvider>
            <AgyModelSelector
                machineId="machine-1"
                isLoading={false}
                error={null}
                availableModels={[]}
                selectedModel={null}
                onModelChange={() => {}}
                {...overrides}
            />
        </I18nProvider>
    )
}

describe('AgyModelSelector', () => {
    it('can return to the default from search when the selected model is no longer listed', () => {
        const onModelChange = vi.fn()
        renderSelector({
            availableModels: [{ modelId: 'new-model', name: 'New' }],
            selectedModel: 'old-model',
            onModelChange
        })
        fireEvent.click(screen.getByRole('combobox', { name: 'Model' }))
        expect(screen.getByRole('button', { name: /old-model.*no longer listed/, pressed: true })).toBeInTheDocument()
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'def' } })
        fireEvent.click(screen.getByRole('button', { name: 'Default' }))
        expect(onModelChange).toHaveBeenCalledWith(null)
    })

    it('says it is fetching models, which is what the wait is actually spent on', () => {
        renderSelector({ isLoading: true })

        expect(screen.getByText('Fetching available models…')).toBeInTheDocument()
        expect(screen.queryByText(/authentication/i)).not.toBeInTheDocument()
    })

    it('still calls out authentication when that is what the machine reported', () => {
        renderSelector({ error: 'Authentication required. Please run `agy` in a terminal to sign in with Google.' })

        expect(screen.getByTestId('agy-model-auth-error')).toBeInTheDocument()
    })

    it('keeps the cached catalog usable while saying the machine failed its last sign-in check, with a way to re-probe', () => {
        const onRetry = vi.fn()
        renderSelector({
            warning: 'Authentication required. Please run `agy` in a terminal to sign in with Google.',
            availableModels: [{ modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }],
            onRetry
        })

        expect(screen.getByTestId('agy-model-list')).toBeInTheDocument()
        expect(screen.getByTestId('agy-model-stale-warning')).toBeInTheDocument()
        expect(screen.queryByTestId('agy-model-auth-error')).not.toBeInTheDocument()

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        expect(onRetry).toHaveBeenCalledTimes(1)
    })

    it('keeps a picked model listed after the catalog stops advertising it', () => {
        renderSelector({
            availableModels: [{ modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }],
            selectedModel: 'gemini-3.5-flash-medium'
        })

        const trigger = screen.getByTestId('agy-model-list')
        expect(trigger).toHaveTextContent('Gemini 3.5 Flash (Medium) (no longer listed)')
        fireEvent.click(trigger)
        expect(screen.getByRole('button', { name: 'Gemini 3.5 Flash (Medium) (no longer listed)', pressed: true })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Gemini 3.8 Flash (High)' })).toBeInTheDocument()
    })

    it('falls back to the wire id for a picked model nobody has a label for', () => {
        renderSelector({
            availableModels: [{ modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }],
            selectedModel: 'gemini-9.9-experimental'
        })

        expect(screen.getByRole('combobox')).toHaveTextContent('gemini-9.9-experimental (no longer listed)')
    })

    it('says a re-probe is running instead of leaving Retry looking idle', () => {
        // The probe runs agy, so the answer can be tens of seconds away; without
        // this the button is the only thing on screen and nothing about it moves.
        const onRetry = vi.fn()
        renderSelector({
            warning: 'Authentication required. Please run `agy` in a terminal to sign in with Google.',
            availableModels: [{ modelId: 'gemini-3.8-flash-high', name: 'Gemini 3.8 Flash (High)' }],
            isFetching: true,
            onRetry
        })

        const button = screen.getByRole('button', { name: 'Fetching available models…' })
        expect(button).toBeDisabled()
        fireEvent.click(button)
        expect(onRetry).not.toHaveBeenCalled()
    })
})
