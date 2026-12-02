// Regression for tiann/hapi#1697: on Android system fonts, weight 600 can
// render identical to 400, so emphasis must use 700 and headings must not
// fall back to body size.
import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import React from 'react'
import { defaultComponents } from '@/components/assistant-ui/markdown-text'

const components = defaultComponents as Record<string, React.ComponentType<{ children?: React.ReactNode }>>

describe('markdown emphasis', () => {
    for (const tag of ['strong', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
        it(`${tag} renders bold (700), not semibold`, () => {
            const Component = components[tag]
            const { container } = render(<Component>x</Component>)
            const className = container.firstElementChild?.className ?? ''
            expect(className).toContain('font-bold')
            expect(className).not.toContain('font-semibold')
        })
    }

    it('h1-h6 are sized above body text in descending order', () => {
        let previous = Infinity
        for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
            const Component = components[tag]
            const { container } = render(<Component>x</Component>)
            const size = Number(container.firstElementChild?.className.match(/text-\[([\d.]+)em\]/)?.[1])
            expect(size, tag).toBeGreaterThan(1)
            expect(size, tag).toBeLessThan(previous)
            previous = size
        }
    })
})
