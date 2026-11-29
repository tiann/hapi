// Layout compensation is not user scroll intent. Scroll events are delivered
// asynchronously, so consumers use the actual (possibly clamped) position.
const pendingCodeWrapScrolls = new WeakMap<HTMLElement, number>()

export function scrollForCodeWrap(scroller: HTMLElement, top: number): void {
    const previousTop = scroller.scrollTop
    scroller.scrollTo({ top, behavior: 'instant' })
    if (scroller.scrollTop !== previousTop) {
        pendingCodeWrapScrolls.set(scroller, scroller.scrollTop)
    }
}

export function consumeCodeWrapScroll(scroller: HTMLElement): boolean {
    const expectedTop = pendingCodeWrapScrolls.get(scroller)
    pendingCodeWrapScrolls.delete(scroller)
    // A real gesture can supersede the correction before the event arrives.
    return expectedTop !== undefined && scroller.scrollTop === expectedTop
}
