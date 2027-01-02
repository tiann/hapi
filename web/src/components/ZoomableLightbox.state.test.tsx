// Regression coverage for tiann/hapi#2335.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZoomableLightbox, type ZoomableLightboxProps } from './ZoomableLightbox'

const close = vi.fn()
function viewer(patch: Partial<ZoomableLightboxProps> = {}) {
    return <ZoomableLightbox open onClose={close} ariaLabel="Image" fitContentKey="image-a"
        fitContentSize={{ width: 400, height: 700 }} {...patch}>
        <svg role="img" aria-label="Content" width="400" height="700" viewBox="0 0 400 700" />
    </ZoomableLightbox>
}
function settleFit() {
    act(() => { vi.advanceTimersByTime(300) })
}
function content() { return screen.getByRole('img', { name: 'Content' }).parentElement! }
function drag() {
    const canvas = content().parentElement!
    Object.defineProperty(canvas, 'setPointerCapture', { value: vi.fn(), configurable: true })
    for (const [type, x, y] of [['pointerdown', 100, 100], ['pointermove', 180, 140], ['pointerup', 180, 140]] as const) {
        const event = new Event(type, { bubbles: true })
        Object.defineProperties(event, {
            pointerId: { value: 1 }, button: { value: 0 }, clientX: { value: x }, clientY: { value: y },
        })
        fireEvent(canvas, event)
    }
}
function interact() {
    fireEvent.click(within(screen.getByRole('dialog')).getByTitle('Zoom in', { exact: true }))
    drag()
    return content().style.transform
}
beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('ZoomableLightbox view state', () => {
    it('starts the content area below the toolbar', () => {
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 49))
        render(viewer())
        settleFit()
        expect(content().parentElement!.style.top).toBe('49px')
    })
    it.each([true, false])('preserves pan and zoom for equal dimensions on repeated parent renders (fitOnOpen=%s)', fitOnOpen => {
        const view = render(viewer({ fitOnOpen }))
        settleFit()
        const moved = interact()
        for (let tick = 0; tick < 3; tick++) {
            view.rerender(viewer({ fitOnOpen, fitContentSize: { width: 400, height: 700 }, title: 'Update ' + tick }))
            settleFit()
            expect(content().style.transform).toBe(moved)
        }
    })
    it.each([{ width: 800, height: 700 }, { width: 400, height: 1400 }])('refits for changed dimensions %j', fitContentSize => {
        const view = render(viewer())
        settleFit()
        const moved = interact()
        view.rerender(viewer({ fitContentSize }))
        settleFit()
        expect(content().style.transform).not.toBe(moved)
        expect(content().style.transform).toContain('0px')
    })
    it('refits for a new content key and resets explicitly', () => {
        const view = render(viewer())
        settleFit()
        const moved = interact()
        view.rerender(viewer({ fitContentKey: 'image-b' }))
        settleFit()
        expect(content().style.transform).not.toBe(moved)
        const initial = content().style.transform
        interact()
        fireEvent.click(screen.getByTitle('Fit to screen', { exact: true }))
        expect(content().style.transform).toBe(initial)
    })
    it.each([
        ['wheel', () => fireEvent.wheel(content().parentElement!, { deltaY: -100 })],
        ['toolbar button', () => fireEvent.click(screen.getByTitle('Zoom in', { exact: true }))],
        ['key', () => fireEvent.keyDown(window, { key: '+' })],
        ['drag', drag],
    ])('keeps a view changed by %s right after opening', (_name, change) => {
        render(viewer())
        act(() => { vi.advanceTimersByTime(20) })
        const fitted = content().style.transform
        change()
        const changed = content().style.transform
        expect(changed).not.toBe(fitted)
        settleFit()
        expect(content().style.transform).toBe(changed)
    })
    it('still fits when the view was changed before the content could be measured', () => {
        const view = render(viewer())
        settleFit()
        const fitted = content().style.transform
        view.unmount()
        render(viewer())
        fireEvent.wheel(content().parentElement!, { deltaY: -100 })
        settleFit()
        expect(content().style.transform).toBe(fitted)
    })
    it('leaves modified zoom keys to the browser', () => {
        render(viewer())
        settleFit()
        const moved = interact()
        fireEvent.keyDown(window, { key: '0', ctrlKey: true })
        fireEvent.keyDown(window, { key: '+', metaKey: true })
        expect(content().style.transform).toBe(moved)
    })
    it('fits when asynchronous dimensions arrive and again on reopening', () => {
        const view = render(viewer({ fitContentKey: null, fitContentSize: null }))
        settleFit()
        view.rerender(viewer())
        settleFit()
        const initial = content().style.transform
        interact()
        view.rerender(viewer({ open: false }))
        expect(screen.queryByRole('dialog')).toBeNull()
        view.rerender(viewer())
        settleFit()
        expect(content().style.transform).toBe(initial)
    })
})
