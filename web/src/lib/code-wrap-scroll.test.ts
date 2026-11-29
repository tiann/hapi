import { describe, expect, it, vi } from 'vitest'
import { consumeCodeWrapScroll, scrollForCodeWrap } from '@/lib/code-wrap-scroll'

function createScroller(top = 20) {
    const element = document.createElement('div')
    element.scrollTop = top
    element.scrollTo = vi.fn((options?: ScrollToOptions | number) => {
        const requested = typeof options === 'object' ? options.top ?? 0 : 0
        element.scrollTop = Math.max(0, Math.min(requested, 100))
    })
    return element
}

describe('code wrap scroll compensation', () => {
    it('consumes only the next event at the actual clamped position', () => {
        const scroller = createScroller()
        scrollForCodeWrap(scroller, 140)
        expect(scroller.scrollTop).toBe(100)
        expect(consumeCodeWrapScroll(scroller)).toBe(true)
        expect(consumeCodeWrapScroll(scroller)).toBe(false)
    })

    it('does not swallow a user scroll that supersedes the correction', () => {
        const scroller = createScroller()
        scrollForCodeWrap(scroller, 50)
        scroller.scrollTop = 51
        expect(consumeCodeWrapScroll(scroller)).toBe(false)
        scroller.scrollTop = 50
        expect(consumeCodeWrapScroll(scroller)).toBe(false)
    })

    it('does not record a correction that leaves the scroller in place', () => {
        const scroller = createScroller(100)
        scrollForCodeWrap(scroller, 140)
        expect(consumeCodeWrapScroll(scroller)).toBe(false)
    })
})
