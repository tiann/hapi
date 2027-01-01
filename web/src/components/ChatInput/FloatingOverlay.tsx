import { memo, type ReactNode, useLayoutEffect, useRef, useState } from 'react'

const VIEWPORT_MARGIN = 8
// Allow for the section heading, search field, provider heading and one result.
const MIN_SEARCH_HEIGHT = 152

interface FloatingOverlayProps {
    children: ReactNode
    maxHeight?: number
    /** For panels whose bottom edge is anchored above the composer. */
    fitAbove?: boolean
}

/**
 * A floating panel container with shadow and rounded corners
 * Used for autocomplete suggestions and settings panels
 */
export const FloatingOverlay = memo(function FloatingOverlay(props: FloatingOverlayProps) {
    const { children, maxHeight: limit = 240, fitAbove } = props
    const panelRef = useRef<HTMLDivElement>(null)
    const [height, setHeight] = useState(limit)
    const [offsetY, setOffsetY] = useState(0)

    useLayoutEffect(() => {
        // The positioning wrapper stays anchored even when the panel moves.
        const anchor = panelRef.current?.parentElement
        if (!fitAbove || !anchor) return
        const viewport = window.visualViewport
        const measure = () => {
            const top = (viewport?.offsetTop ?? 0) + VIEWPORT_MARGIN
            const available = Math.max(0, (viewport?.height ?? window.innerHeight) - 2 * VIEWPORT_MARGIN)
            const space = anchor.getBoundingClientRect().bottom - top
            // On short screens, let the sheet cover the draft and end above the keyboard.
            const room = space < MIN_SEARCH_HEIGHT ? available : Math.min(space, available)
            setHeight(Math.min(limit, room))
            setOffsetY(room - space)
        }
        measure()
        // Widgets and draft changes can move the anchor without resizing the viewport.
        const composer = anchor.closest('form')
        const observer = composer && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null
        if (composer) observer?.observe(composer)
        window.addEventListener('resize', measure)
        viewport?.addEventListener('resize', measure)
        viewport?.addEventListener('scroll', measure)
        return () => {
            observer?.disconnect()
            window.removeEventListener('resize', measure)
            viewport?.removeEventListener('resize', measure)
            viewport?.removeEventListener('scroll', measure)
        }
    }, [fitAbove, limit])

    const maxHeight = fitAbove ? height : limit
    const transform = fitAbove && offsetY ? `translateY(${offsetY}px)` : undefined
    // If even the full viewport is too short, let the search field scroll with the rows.
    const compact = fitAbove && maxHeight < MIN_SEARCH_HEIGHT

    return (
        <div
            ref={panelRef}
            className="overflow-hidden rounded-xl border border-[var(--app-divider)] bg-[var(--app-bg)] shadow-lg"
            style={{ maxHeight, transform }}
        >
            <div className={compact ? 'overflow-y-auto [&_.sticky]:static' : 'overflow-y-auto'} style={{ maxHeight }}>
                {children}
            </div>
        </div>
    )
})
