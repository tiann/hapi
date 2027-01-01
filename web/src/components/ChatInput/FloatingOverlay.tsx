import { memo, type ReactNode, useLayoutEffect, useRef, useState } from 'react'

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

    useLayoutEffect(() => {
        const panel = panelRef.current
        if (!fitAbove || !panel) return
        const viewport = window.visualViewport
        const measure = () => {
            // The keyboard moves the composer and can also pan the visual viewport.
            const space = panel.getBoundingClientRect().bottom - (viewport?.offsetTop ?? 0) - 8
            setHeight(Math.max(0, Math.min(limit, space)))
        }
        measure()
        // Widgets and draft changes can move the anchor without resizing the viewport.
        const composer = panel.closest('form')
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

    return (
        <div
            ref={panelRef}
            className="overflow-hidden rounded-xl border border-[var(--app-divider)] bg-[var(--app-bg)] shadow-lg"
            style={{ maxHeight }}
        >
            <div className="overflow-y-auto" style={{ maxHeight }}>
                {children}
            </div>
        </div>
    )
})
