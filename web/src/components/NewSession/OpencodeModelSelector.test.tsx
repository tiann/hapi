import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/lib/i18n-context'
import { OpencodeModelSelector } from './OpencodeModelSelector'

describe('OpencodeModelSelector', () => {
    it('searches the raw ID and keeps the default annotation on the display name', () => {
        const onModelChange = vi.fn()
        render(<I18nProvider>
            <OpencodeModelSelector
                cwd="/project"
                machineId="machine-1"
                isLoading={false}
                error={null}
                availableModels={[{ modelId: 'vendor/fast-1', name: 'Fast' }]}
                currentModelId="vendor/fast-1"
                selectedModel={null}
                onModelChange={onModelChange}
            />
        </I18nProvider>)

        fireEvent.click(screen.getByRole('combobox', { name: 'Model' }))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'VENDOR/' } })
        fireEvent.click(screen.getByRole('button', { name: 'Fast (Default)' }))
        expect(onModelChange).toHaveBeenCalledWith('vendor/fast-1')
    })

    it('allows picking a discovered model directly without typing', () => {
        const onModelChange = vi.fn()
        render(<I18nProvider>
            <OpencodeModelSelector
                cwd="/project"
                machineId="machine-1"
                isLoading={false}
                error={null}
                availableModels={[{ modelId: 'openai/gpt-5.4', name: 'GPT-5.4' }]}
                currentModelId="openai/gpt-5.4"
                selectedModel={null}
                onModelChange={onModelChange}
            />
        </I18nProvider>)

        fireEvent.click(screen.getByRole('combobox'))
        fireEvent.click(screen.getByRole('button', { name: 'GPT-5.4 (Default)' }))
        expect(onModelChange).toHaveBeenCalledWith('openai/gpt-5.4')
    })
})
