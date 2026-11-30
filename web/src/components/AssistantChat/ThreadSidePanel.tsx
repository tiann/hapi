import { CloseIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'

/**
 * The shell of a panel that opens over the thread, from its right edge. The conversation outline
 * and the pending panel are drawn in it, so that the two look and move the same: a sheet 24rem
 * wide over a scrim that closes it when pressed.
 *
 * `phoneWidth` is how wide the sheet is on a phone, where 24rem is more than the screen has: the
 * whole width by default, or less — a sheet that leaves a strip of the scrim showing can be closed
 * by a press on it, where one that takes the whole width has only its ✕.
 */
export function threadSidePanelClass(phoneWidth = 'w-full'): string {
    return `thread-side-panel absolute inset-y-0 right-0 z-30 flex ${phoneWidth} max-w-[24rem] flex-col bg-[var(--app-bg)] shadow-2xl sm:w-[24rem]`
}

/** The shell, as wide as a phone is. */
export const THREAD_SIDE_PANEL_CLASS = threadSidePanelClass()

/** The shell, 3rem short of a phone's width: the strip left is the scrim, and a press on it closes the panel. */
export const THREAD_SIDE_PANEL_WITH_SCRIM_STRIP_CLASS = threadSidePanelClass('w-[calc(100%-3rem)]')

/** The line down the panel's left edge. */
export function ThreadSidePanelEdge() {
    return <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 -left-px w-px bg-[var(--app-border)]" />
}

export const THREAD_SIDE_PANEL_HEADER_CLASS = 'border-b border-[var(--app-border)] p-3'

/** The panel's ✕. */
export function ThreadSidePanelCloseButton(props: { closeLabel: string; onClose: () => void }) {
    return (
        <Button
            variant="outline"
            type="button"
            onClick={props.onClose}
            aria-label={props.closeLabel}
            title={props.closeLabel}
            className="h-9 w-9 shrink-0 px-0"
        >
            <CloseIcon className="h-4 w-4" />
        </Button>
    )
}

/** Whether the element that took the focus is a panel's scrim: it is pressed to close, and is no leaving of the panel. */
export function isThreadSidePanelScrim(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest('[data-thread-side-panel-scrim]') !== null
}

/** Behind the panel: the thread, dimmed. A press there closes the panel. */
export function ThreadSidePanelScrim(props: { closeLabel: string; onClose: () => void }) {
    return (
        <button
            type="button"
            data-thread-side-panel-scrim="true"
            className="thread-side-panel-scrim absolute inset-0 z-20 bg-black/20"
            aria-label={props.closeLabel}
            onClick={props.onClose}
        />
    )
}
