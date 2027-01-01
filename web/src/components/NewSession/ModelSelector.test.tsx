import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { ModelSelector } from './ModelSelector'
import { buildNewSessionCursorPickerState } from './newSessionCursorModels'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

const baseProps = {
    agent: 'pi' as const,
    model: 'auto',
    isDisabled: false,
    onModelChange: vi.fn(),
    options: [
        { value: 'auto', label: 'Default' },
        { value: 'first/alpha-1', label: 'Fast', group: 'First' },
        { value: 'second/alpha-1', label: 'Fast', group: 'Second' },
    ],
}

describe('ModelSelector', () => {
    it('opens a single dropdown with focused search and preserves provider identity', () => {
        const onModelChange = vi.fn()
        const { rerender } = render(<ModelSelector {...baseProps} onModelChange={onModelChange} />)
        const trigger = screen.getByRole('combobox', { name: 'newSession.model' })
        expect(trigger).toHaveTextContent('Default')
        expect(screen.queryByRole('button', { name: 'misc.searchModels' })).toBeNull()
        expect(screen.queryByRole('searchbox')).toBeNull()

        fireEvent.click(trigger)
        expect(trigger).toHaveAttribute('aria-expanded', 'true')
        const menu = within(screen.getByRole('dialog'))
        const input = menu.getByRole('searchbox')
        expect(input).toHaveFocus()
        fireEvent.change(input, { target: { value: '  fAsT ' } })
        expect(menu.getByRole('button', { name: 'Fast (First)' })).toBeInTheDocument()
        expect(menu.getByRole('button', { name: 'Fast (Second)' })).toBeInTheDocument()
        expect(menu.queryByText('Default')).toBeNull()
        fireEvent.change(input, { target: { value: '' } })
        expect(menu.getByRole('button', { name: 'Default', pressed: true })).toBeInTheDocument()
        fireEvent.change(input, { target: { value: 'SECOND/alpha' } })
        expect(menu.queryByText('First')).toBeNull()
        expect(menu.getByText('Second')).toBeInTheDocument()
        expect(trigger).toHaveTextContent('Default')
        expect(onModelChange).not.toHaveBeenCalled()
        fireEvent.click(menu.getByRole('button', { name: 'Fast (Second)' }))
        expect(onModelChange).toHaveBeenCalledExactlyOnceWith('second/alpha-1')
        expect(trigger).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByRole('searchbox')).toBeNull()
        rerender(<ModelSelector {...baseProps} model="second/alpha-1" onModelChange={onModelChange} />)
        expect(trigger).toHaveTextContent('Fast')
        expect(trigger).toHaveAccessibleDescription('Fast (Second)')
        fireEvent.click(trigger)
        expect(screen.getByRole('searchbox')).toHaveValue('')
        expect(screen.getByRole('button', { name: 'Fast (Second)', pressed: true })).toBeInTheDocument()
    })

    it('supports arrow navigation and dismisses with Escape without committing a change', () => {
        const onModelChange = vi.fn()
        render(<ModelSelector {...baseProps} onModelChange={onModelChange} />)
        const trigger = screen.getByRole('combobox')
        fireEvent.keyDown(trigger, { key: 'ArrowDown' })
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'first/' } })
        fireEvent.keyDown(input, { key: 'ArrowDown' })
        const result = screen.getByRole('button', { name: 'Fast (First)' })
        expect(result).toHaveFocus()
        fireEvent.keyDown(result, { key: 'ArrowUp' })
        expect(input).toHaveFocus()
        fireEvent.keyDown(input, { key: 'Escape' })
        expect(screen.queryByRole('searchbox')).toBeNull()
        expect(onModelChange).not.toHaveBeenCalled()
    })

    it('closes the picker while loading and does not reopen it on refresh', () => {
        const { rerender } = render(<ModelSelector {...baseProps} />)
        const trigger = screen.getByRole('combobox')
        fireEvent.click(trigger)
        expect(screen.getByRole('searchbox')).toBeInTheDocument()
        rerender(<ModelSelector {...baseProps} isLoading />)
        expect(trigger).toBeDisabled()
        expect(screen.queryByRole('searchbox')).toBeNull()
        fireEvent.click(trigger)
        rerender(<ModelSelector {...baseProps} />)
        expect(trigger).toBeEnabled()
        expect(screen.queryByRole('searchbox')).toBeNull()
    })

    it('groups interleaved providers and keeps the active selection on an empty result', () => {
        render(<ModelSelector {...baseProps} options={[
            ...baseProps.options,
            { value: 'first/beta-2', label: 'Beta', group: 'First' },
        ]} />)
        fireEvent.click(screen.getByRole('combobox'))
        expect(screen.getAllByText('First')).toHaveLength(1)
        const input = screen.getByRole('searchbox')
        fireEvent.change(input, { target: { value: 'no-such-model' } })
        expect(screen.getByRole('status')).toHaveTextContent('misc.noMatchingModels')
        fireEvent.change(input, { target: { value: '' } })
        expect(screen.getByRole('button', { name: 'Default', pressed: true })).toBeInTheDocument()
    })

    it('finds Cursor families by variant ID without resetting the selected variant on reselection', () => {
        const acpId = 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        const picker = buildNewSessionCursorPickerState(
            [{ modelId: acpId }],
            'gpt-5.5-high-fast',
            [{ modelId: 'gpt-5.5-high-fast' }, { modelId: 'gpt-5.5-medium' }]
        )
        expect(picker.effortOptions.map(option => option.value)).toEqual(['gpt-5.5-high-fast', 'gpt-5.5-medium'])
        const onModelChange = vi.fn()
        render(<ModelSelector {...baseProps} agent="cursor" model="gpt-5.5"
            options={picker.modelOptions} onModelChange={onModelChange}
        />)
        fireEvent.click(screen.getByRole('combobox'))
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: acpId } })
        expect(screen.getByRole('button', { name: 'gpt-5.5', pressed: true })).toBeInTheDocument()
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'GPT-5.5-HIGH-FAST' } })
        fireEvent.click(screen.getByRole('button', { name: 'gpt-5.5', pressed: true }))
        expect(onModelChange).not.toHaveBeenCalled()
        expect(screen.queryByRole('searchbox')).toBeNull()
    })

    it('keeps Cursor variants as a native select without model search', () => {
        const onModelChange = vi.fn()
        render(<ModelSelector {...baseProps} agent="cursor" searchable={false} label="Variant"
            options={[{ value: 'auto', label: 'Default' }, { value: 'fast', label: 'Fast' }]}
            onModelChange={onModelChange}
        />)
        const select = screen.getByRole('combobox', { name: 'Variant' })
        fireEvent.change(select, { target: { value: 'fast' } })
        expect(onModelChange).toHaveBeenCalledWith('fast')
        expect(screen.queryByRole('searchbox')).toBeNull()
    })

    it('renders nothing when options are empty', () => {
        render(<ModelSelector {...baseProps} options={[]} />)
        expect(screen.queryByRole('combobox')).toBeNull()
    })
})
