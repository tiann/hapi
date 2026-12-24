import { useEffect } from 'react'

function preventDefault(event: Event) {
    event.preventDefault()
}

// Lightboxes zoom their own content on wheel. React registers wheel listeners as
// passive, so they cannot stop the browser from also zooming the page.
function onWheel(event: WheelEvent) {
    if (event.ctrlKey && event.target instanceof Element && event.target.closest('[data-wheel-zoom]')) {
        event.preventDefault()
    }
}

/** Blocks touch pinch zoom of the app shell; Ctrl+wheel and Ctrl +/-/0 stay with the browser. */
export function usePageZoomGuard(): void {
    useEffect(() => {
        document.addEventListener('gesturestart', preventDefault, { passive: false })
        document.addEventListener('gesturechange', preventDefault, { passive: false })
        document.addEventListener('gestureend', preventDefault, { passive: false })
        window.addEventListener('wheel', onWheel, { passive: false })

        return () => {
            document.removeEventListener('gesturestart', preventDefault)
            document.removeEventListener('gesturechange', preventDefault)
            document.removeEventListener('gestureend', preventDefault)
            window.removeEventListener('wheel', onWheel)
        }
    }, [])
}
