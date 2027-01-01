import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

import { ModelSelector } from './ModelSelector'

const baseProps = {
    agent: 'pi' as const,
    model: 'auto',
    isDisabled: false,
    onModelChange: vi.fn(),
}

describe('ModelSelector', () => {
    it('searches grouped models without changing the selection until a result is picked', () => {
        const onModelChange = vi.fn()
        render(<ModelSelector
            {...baseProps}
            options={[
                { value: 'auto', label: 'Default' },
                { value: 'first/alpha-1', label: 'Fast', group: 'First' },
                { value: 'second/alpha-1', label: 'Fast', group: 'Second' },
            ]}
            onModelChange={onModelChange}
        />)
        const select = screen.getByRole('combobox')
        const open = screen.getByRole('button', { name: 'misc.searchModels' })
        fireEvent.click(open)
        const dialog = within(screen.getByRole('dialog'))
        const input = dialog.getByRole('searchbox')
        fireEvent.change(input, { target: { value: '  fAsT ' } })
        expect(dialog.getAllByRole('button', { name: 'Fast' })).toHaveLength(2)
        expect(dialog.queryByText('Default')).toBeNull()
        fireEvent.change(input, { target: { value: '' } })
        expect(dialog.getByRole('button', { name: 'Default', pressed: true })).toBeInTheDocument()
        fireEvent.change(input, { target: { value: 'SECOND/alpha' } })
        expect(dialog.queryByText('First')).toBeNull()
        expect(dialog.getByText('Second')).toBeInTheDocument()
        expect(select).toHaveValue('auto')
        expect(onModelChange).not.toHaveBeenCalled()
        fireEvent.click(dialog.getByRole('button', { name: 'Fast' }))
        expect(onModelChange).toHaveBeenCalledWith('second/alpha-1')
        expect(screen.queryByRole('dialog')).toBeNull()
        fireEvent.click(open)
        expect(screen.getByRole('searchbox')).toHaveValue('')
    })

    it('disables search along with the native select while loading', () => {
        render(<ModelSelector {...baseProps} isLoading options={[
            { value: 'auto', label: 'Default' },
            { value: 'alpha', label: 'Alpha' },
        ]} />)
        expect(screen.getByRole('combobox')).toBeDisabled()
        expect(screen.getByRole('button', { name: 'misc.searchModels' })).toBeDisabled()
    })

    it('renders provider-grouped options as optgroups', () => {
        const { container } = render(
            <ModelSelector
                {...baseProps}
                options={[
                    { value: 'auto', label: 'Default' },
                    { value: 'openai-codex/gpt-5.6-sol', label: 'gpt-5.6-sol', group: 'Openai-codex' },
                    { value: 'opencode-go/gpt-5.6-sol', label: 'gpt-5.6-sol', group: 'Opencode-go' },
                ]}
            />
        )
        const groups = container.querySelectorAll('optgroup')
        expect(groups).toHaveLength(2)
        expect(groups[0]?.getAttribute('label')).toBe('Openai-codex')
        expect(groups[1]?.getAttribute('label')).toBe('Opencode-go')
        // Identical labels from different providers stay distinct options.
        expect(container.querySelectorAll('option')).toHaveLength(3)
    })

    it('renders ungrouped options as plain options', () => {
        const { container } = render(
            <ModelSelector
                {...baseProps}
                options={[
                    { value: 'auto', label: 'Default' },
                    { value: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
                ]}
            />
        )
        expect(container.querySelectorAll('optgroup')).toHaveLength(0)
        expect(container.querySelectorAll('option')).toHaveLength(2)
    })

    it('renders nothing when options are empty', () => {
        const { container } = render(<ModelSelector {...baseProps} options={[]} />)
        expect(container.querySelector('select')).toBeNull()
    })
})
