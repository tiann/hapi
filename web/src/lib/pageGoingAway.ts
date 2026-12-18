/**
 * Whether this page is on its way out: it has been told so (`pagehide`) and not brought back since.
 *
 * A browser fails whatever a page had on the wire once the page goes out of it — a reload, a tab
 * closing, another page opened over it — and the page is told of each failure before it is gone.
 * That is not the line being down: the request may be at the hub already, and what became of it is
 * not this page's to know any more. A send is not failed by it (useSendMessage): what was on its way
 * is left as such, for the page that comes after to ask the hub about first.
 *
 * A page the browser kept for going back is brought back as it was, and told so (`pageshow`).
 */
let goingAway = false

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', () => {
        goingAway = true
    })
    window.addEventListener('pageshow', () => {
        goingAway = false
    })
}

/** Reads only: it is asked while a send's failure is being dealt with. */
export function pageIsGoingAway(): boolean {
    return goingAway
}

/** Test seam: the page is on its way out, or is back. */
export function setPageGoingAwayForTests(going: boolean): void {
    goingAway = going
}
