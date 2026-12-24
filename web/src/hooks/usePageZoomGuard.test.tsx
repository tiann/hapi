import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { usePageZoomGuard } from './usePageZoomGuard'

function Harness() {
    usePageZoomGuard()
    return (
        <>
            <p>page</p>
            <div data-wheel-zoom><p>lightbox</p></div>
        </>
    )
}

afterEach(cleanup)

// dispatchEvent returns false when a listener prevented the browser default.
it('leaves browser zoom alone except inside a lightbox', () => {
    render(<Harness />)
    const ctrlWheel = () => new WheelEvent('wheel', { ctrlKey: true, bubbles: true, cancelable: true })
    const ctrlPlus = new KeyboardEvent('keydown', { key: '+', ctrlKey: true, bubbles: true, cancelable: true })

    expect(screen.getByText('page').dispatchEvent(ctrlWheel())).toBe(true)
    expect(screen.getByText('page').dispatchEvent(ctrlPlus)).toBe(true)
    expect(screen.getByText('lightbox').dispatchEvent(ctrlWheel())).toBe(false)
})
