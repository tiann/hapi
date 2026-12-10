import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { PeerDefaultModels } from './PeerDefaultModels'

const api = {
    getMachines: vi.fn().mockResolvedValue({ machines: [{ id: 'm1', metadata: { homeDir: '/home/u' } }] }),
    getMachineClaudeModels: vi.fn().mockResolvedValue({ success: true, availableModels: [] }),
    getMachineAgyModels: vi.fn().mockResolvedValue({ success: true, availableModels: [{ modelId: 'gemini-x', name: 'Gemini X' }] })
} as unknown as ApiClient

describe('PeerDefaultModels', () => {
    it('patches one flavor at a time, from a dropdown or free text', async () => {
        const onChange = vi.fn()
        render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <I18nProvider>
                    <PeerDefaultModels api={api} models={{ claude: 'opus', codex: 'gpt-x', agy: 'gone-model' }} onChange={onChange} />
                </I18nProvider>
            </QueryClientProvider>
        )

        const agy = await screen.findByRole('combobox', { name: 'Default models: agy' })
        // A stored model the machine does not list stays selected.
        expect(agy).toHaveValue('gone-model')
        fireEvent.change(agy, { target: { value: 'gemini-x' } })
        expect(onChange).toHaveBeenLastCalledWith('agy', 'gemini-x')
        fireEvent.change(agy, { target: { value: '' } })
        expect(onChange).toHaveBeenLastCalledWith('agy', '')

        // The hub refills claude's stock model, so claude offers no clearing option.
        const claude = screen.getByRole('combobox', { name: 'Default models: claude' })
        expect(claude).toHaveValue('opus')
        expect(within(claude).queryByRole('option', { name: 'Default' })).not.toBeInTheDocument()

        // No catalog (this api cannot list codex models): free text.
        const codex = screen.getByRole('textbox', { name: 'Default models: codex' })
        expect(codex).toHaveValue('gpt-x')
        fireEvent.change(codex, { target: { value: ' gpt-y ' } })
        fireEvent.blur(codex)
        expect(onChange).toHaveBeenLastCalledWith('codex', 'gpt-y')
    })
})
