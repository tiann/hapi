// Layout compensation is not user scroll intent. Scroll events are delivered
// asynchronously, so consumers use the actual (possibly clamped) position.
const pendingCodeWrapScrolls = new WeakMap<HTMLElement, number>()

export function restoreCodeWrapScroll(scroller: HTMLElement, previousTop: number, delta: number): void {
    if (delta !== 0) scroller.scrollTo({ top: scroller.scrollTop + delta, behavior: 'instant' })
    // A height decrease can clamp scrollTop, even if the anchor needs no correction.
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
