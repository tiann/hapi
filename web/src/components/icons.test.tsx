import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { ArchiveIcon, CheckIcon, CloseIcon } from './icons'

function svgClasses(node: React.ReactElement): string[] {
    const { container } = render(node)
    const svg = container.querySelector('svg')
    if (!svg) throw new Error('icon did not render an <svg>')
    return (svg.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
}

describe('shared icons sizing', () => {
    it('defaults to h-4 w-4 without a className', () => {
        const classes = svgClasses(<CheckIcon />)
        expect(classes).toContain('h-4')
        expect(classes).toContain('w-4')
    })

    it('keeps the default size when the className is colour-only', () => {
        for (const icon of [<CheckIcon key="c" className="text-[var(--app-hint)]" />, <ArchiveIcon key="a" className="text-red-500" />]) {
            const classes = svgClasses(icon)
            expect(classes).toContain('h-4')
            expect(classes).toContain('w-4')
        }
    })

    it('lets an explicit size replace the default', () => {
        const classes = svgClasses(<CloseIcon className="h-[18px] w-[18px] text-[var(--app-hint)]" />)
        expect(classes).toContain('h-[18px]')
        expect(classes).toContain('w-[18px]')
        expect(classes).toContain('text-[var(--app-hint)]')
        expect(classes).not.toContain('h-4')
        expect(classes).not.toContain('w-4')
    })
})
