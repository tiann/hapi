import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@testing-library/react'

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

    it('displays the guaranteed default when untouched (undefined), without that display implying an explicit choice', () => {
        const { container } = render(<MuseaiModeSelector {...baseProps} value={undefined} />)
        const select = container.querySelector('select')
        expect(select?.value).toBe('cloud_muse')
    })

    it('displays a touched value as-is', () => {
        const { container } = render(<MuseaiModeSelector {...baseProps} value="local_coding" />)
        const select = container.querySelector('select')
        expect(select?.value).toBe('local_coding')
    })

    it('reports the selected value through onChange when the user picks one', () => {
        const onChange = vi.fn()
        const { container } = render(<MuseaiModeSelector {...baseProps} value={undefined} onChange={onChange} />)
        const select = container.querySelector('select')!
        fireEvent.change(select, { target: { value: 'local_coding' } })
        expect(onChange).toHaveBeenCalledWith('local_coding')
    })
})
