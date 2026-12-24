import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ApiClient } from '@/api/client'
import { I18nProvider } from '@/lib/i18n-context'
import { PeerDefaultModels } from './PeerDefaultModels'

const api = {
    getMachines: vi.fn().mockResolvedValue({ machines: [{ id: 'm1', metadata: { homeDir: '/home/u' } }] }),
    getMachineClaudeModels: vi.fn().mockResolvedValue({ success: true, availableModels: [{ value: 'opus', displayName: 'Opus' }] }),
    getMachineAgyModels: vi.fn().mockResolvedValue({ success: true, availableModels: [
        { modelId: 'gemini-x-medium', name: 'Gemini X (Medium)' },
        { modelId: 'gemini-x-high', name: 'Gemini X (High)' }
    ] }),
    getMachineCursorModels: vi.fn().mockResolvedValue({ success: true, availableModels: [
        { modelId: 'gpt-9[effort=low]' },
        { modelId: 'gpt-9[effort=high]' }
    ] })
} as unknown as ApiClient

function renderRows(client: ApiClient, models: Record<string, string>, onChange = vi.fn()) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <I18nProvider>
                <PeerDefaultModels api={client} models={models} onChange={onChange} />
            </I18nProvider>
        </QueryClientProvider>
    )
    return onChange
}

describe('PeerDefaultModels', () => {
    it('patches one flavor at a time, from a dropdown or free text', async () => {
        const onChange = renderRows(api, { claude: 'opus', codex: 'gpt-x', agy: 'gone-model' })

        const agy = await screen.findByRole('combobox', { name: 'Default models: agy' })
        // A stored model the machine does not list stays selected.
        expect(agy).toHaveValue('gone-model')
        // The exact variant id is saved: the base id alone is not launchable.
        fireEvent.change(agy, { target: { value: 'gemini-x-high' } })
        expect(onChange).toHaveBeenLastCalledWith('agy', 'gemini-x-high')
        // Cursor variants stay distinguishable in a closed select.
        const cursor = screen.getByRole('combobox', { name: 'Default models: cursor' })
        expect(await within(cursor).findByRole('option', { name: 'gpt-9 · effort=high' })).toBeInTheDocument()
        fireEvent.change(agy, { target: { value: '' } })
        expect(onChange).toHaveBeenLastCalledWith('agy', '')

        // Claude can be reset even when its catalog omits the stock model.
        const claude = screen.getByRole('combobox', { name: 'Default models: claude' })
        expect(claude).toHaveValue('opus')
        fireEvent.change(claude, { target: { value: '' } })
        expect(onChange).toHaveBeenLastCalledWith('claude', '')

        // No catalog (this api cannot list codex models): free text.
        const codex = screen.getByRole('textbox', { name: 'Default models: codex' })
        expect(codex).toHaveValue('gpt-x')
        fireEvent.change(codex, { target: { value: ' gpt-y ' } })
        fireEvent.blur(codex)
        expect(onChange).toHaveBeenLastCalledWith('codex', 'gpt-y')
    })

    it('keeps a draft when an earlier save lands while typing', async () => {
        const rows = (model: string) => (
            <QueryClientProvider client={queryClient}>
                <I18nProvider>
                    <PeerDefaultModels api={api} models={{ codex: model }} onChange={onChange} />
                </I18nProvider>
            </QueryClientProvider>
        )
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const onChange = vi.fn()
        const view = render(rows('gpt-a'))
        const input = screen.getByRole('textbox', { name: 'Default models: codex' })
        fireEvent.focus(input)
        fireEvent.change(input, { target: { value: 'gpt-c' } })
        view.rerender(rows('gpt-b'))
        expect(input).toHaveValue('gpt-c')
        fireEvent.blur(input)
        expect(onChange).toHaveBeenCalledExactlyOnceWith('codex', 'gpt-c')

        // Merely focusing a row must not write a stale value back.
        fireEvent.focus(input)
        view.rerender(rows('gpt-d'))
        fireEvent.blur(input)
        expect(onChange).toHaveBeenCalledOnce()
    })

    it('keeps free text for claude when discovery lists nothing', async () => {
        renderRows({ ...api, getMachineClaudeModels: vi.fn().mockResolvedValue({ success: true, availableModels: [] }) } as unknown as ApiClient, {})
        await screen.findByRole('combobox', { name: 'Default models: agy' })
        expect(screen.getByRole('textbox', { name: 'Default models: claude' })).toBeInTheDocument()
    })

    it('keeps a draft when the catalog arrives mid-typing', async () => {
        let resolve!: (value: unknown) => void
        const onChange = renderRows({
            ...api,
            getMachineClaudeModels: vi.fn(() => new Promise((done) => { resolve = done }))
        } as unknown as ApiClient, {})
        await screen.findByRole('combobox', { name: 'Default models: agy' })
        const input = screen.getByRole('textbox', { name: 'Default models: claude' })
        fireEvent.focus(input)
        fireEvent.change(input, { target: { value: 'claude-custom' } })
        await act(async () => { resolve({ success: true, availableModels: [{ value: 'opus', displayName: 'Opus' }] }) })
        expect(input).toHaveValue('claude-custom')
        fireEvent.blur(input)
        expect(onChange).toHaveBeenLastCalledWith('claude', 'claude-custom')
        expect(await screen.findByRole('combobox', { name: 'Default models: claude' })).toBeInTheDocument()
    })
})
