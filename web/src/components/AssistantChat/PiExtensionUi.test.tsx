import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { PiExtensionUi } from './PiExtensionUi'

afterEach(cleanup)

describe('PiExtensionUi', () => {
    it('renders nothing without data', () => {
        const { container: a } = render(<PiExtensionUi state={null} placement="aboveEditor" />)
        const { container: b } = render(<PiExtensionUi state={{ status: {}, widgets: {} }} placement="belowEditor" />)
        expect(a).toBeEmptyDOMElement()
        expect(b).toBeEmptyDOMElement()
    })

    it('shows joined status and widgets by placement', () => {
        const state = {
            status: { a: 'one', b: 'two' },
            widgets: {
                up: { lines: ['u1', 'u2'], placement: 'aboveEditor' as const },
                down: { lines: ['d1'], placement: 'belowEditor' as const }
            }
        }
        render(<><PiExtensionUi state={state} placement="aboveEditor" /><PiExtensionUi state={state} placement="belowEditor" /></>)
        expect(screen.getByTestId('pi-extension-ui-aboveEditor').textContent).toContain('one · two')
        expect(screen.getByTestId('pi-extension-ui-aboveEditor').textContent).toContain('u1')
        expect(screen.getByTestId('pi-extension-ui-aboveEditor').textContent).not.toContain('d1')
        expect(screen.getByTestId('pi-extension-ui-belowEditor').textContent).toBe('d1')
    })
})
