import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

vi.mock('@/lib/use-translation', () => ({
    useTranslation: () => ({ t: (key: string) => key }),
}))

import { MuseaiModeSelector } from './MuseaiModeSelector'

const baseProps = {
    agent: 'museai' as const,
    isDisabled: false,
    onChange: vi.fn(),
}

describe('MuseaiModeSelector', () => {
    it('renders nothing for a non-museai agent', () => {
        const { container } = render(<MuseaiModeSelector {...baseProps} agent="claude" value={undefined} />)
        expect(container.querySelector('select')).toBeNull()
    })

    it('exposes an accessible name on the select itself, not just a sibling label', () => {
        // Regression: a plain <label> with no htmlFor/id association does not
        // give the <select> an accessible name — screen readers announce it
        // unlabelled. aria-label on the control itself (matching
        // FastModeSelector's convention) fixes that and makes it queryable
        // by role+name, the same way FastModeSelector already is.
        render(<MuseaiModeSelector {...baseProps} value={undefined} />)
        expect(screen.getByRole('combobox', { name: 'newSession.museaiMode' })).toBeInTheDocument()
    })

    it('displays Runner default when untouched (undefined), as a distinct option from either explicit mode', () => {
        const { container, getByText } = render(<MuseaiModeSelector {...baseProps} value={undefined} />)
        const select = container.querySelector('select')
        expect(select?.value).toBe('')
        expect(getByText('newSession.museaiMode.runnerDefault')).toBeInTheDocument()
    })

    it('displays a touched value as-is', () => {
        const { container } = render(<MuseaiModeSelector {...baseProps} value="local_coding" />)
        const select = container.querySelector('select')
        expect(select?.value).toBe('local_coding')
    })

    it('reports a concrete value through onChange when the user picks one', () => {
        const onChange = vi.fn()
        const { container } = render(<MuseaiModeSelector {...baseProps} value={undefined} onChange={onChange} />)
        const select = container.querySelector('select')!
        fireEvent.change(select, { target: { value: 'local_coding' } })
        expect(onChange).toHaveBeenCalledWith('local_coding')
    })

    it('explicitly picking Cloud Muse is a real change from Runner default, even when the runner already defaults to it', () => {
        // Regression: the untouched state used to render as 'cloud_muse'
        // directly, so re-selecting the already-displayed option fired no
        // change event — leaving no way to force cloud_muse when the runner
        // actually defaults to local_coding. Runner default is now its own
        // option, so picking Cloud Muse is always a genuine state change.
        const onChange = vi.fn()
        const { container } = render(<MuseaiModeSelector {...baseProps} value={undefined} onChange={onChange} />)
        const select = container.querySelector('select')!
        fireEvent.change(select, { target: { value: 'cloud_muse' } })
        expect(onChange).toHaveBeenCalledWith('cloud_muse')
    })

    it('reports undefined through onChange when switching back to Runner default', () => {
        const onChange = vi.fn()
        const { container } = render(<MuseaiModeSelector {...baseProps} value="local_coding" onChange={onChange} />)
        const select = container.querySelector('select')!
        fireEvent.change(select, { target: { value: '' } })
        expect(onChange).toHaveBeenCalledWith(undefined)
    })
})
