import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * EventSource reports an error the moment a connection drops, including while
 * it is already retrying on its own - `readyState` is still CONNECTING and the
 * stream is usually back within a few seconds. Showing the banner immediately
 * turns those self-healing blips into a full-width "connection lost" warning,
 * which reads as a broken network even though nothing was lost.
 *
 * Waiting out a short grace period keeps genuine outages visible (the banner
 * still appears, just a moment later) while silent recoveries stay silent.
 * Two seconds, and no longer than that on top of it (App used to wait two
 * more): on a weak line the first seconds of an outage are when what the
 * page shows is most behind, and the native apps say the same after 2s.
 * The sibling syncing banner debounces the same way in `useSyncingState`.
 */
export const RECONNECTING_BANNER_DELAY_MS = 2_000

export function useReconnectingState(): {
    isReconnecting: boolean
    reason: string | null
    reportConnect: () => void
    reportDisconnect: (reason: string) => void
} {
    const [isReconnecting, setIsReconnecting] = useState(false)
    const [reason, setReason] = useState<string | null>(null)
    const delayTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    /** The drop not yet said, with the reason that started the outage; null once the stream is back. */
    const droppedRef = useRef<{ reason: string } | null>(null)

    const clearPending = useCallback(() => {
        if (delayTimeoutRef.current) {
            clearTimeout(delayTimeoutRef.current)
            delayTimeoutRef.current = null
        }
    }, [])

    /** Starts the wait after a drop, for a page that is to be seen; a hidden page's wait starts when it is visible. */
    const startWaiting = useCallback(() => {
        const dropped = droppedRef.current
        if (!dropped || delayTimeoutRef.current || document.hidden) return
        delayTimeoutRef.current = setTimeout(() => {
            delayTimeoutRef.current = null
            setIsReconnecting(true)
            setReason(dropped.reason)
        }, RECONNECTING_BANNER_DELAY_MS)
    }, [])

    const reportConnect = useCallback(() => {
        droppedRef.current = null
        clearPending()
        setIsReconnecting(false)
        setReason(null)
    }, [clearPending])

    const reportDisconnect = useCallback((nextReason: string) => {
        // A reconnect attempt can fail repeatedly; keep the grace period
        // anchored to the first drop so the banner is not pushed back forever,
        // and keep the reason that started the outage.
        if (!droppedRef.current) {
            droppedRef.current = { reason: nextReason }
        }
        startWaiting()
    }, [startWaiting])

    useEffect(() => {
        // The wait is kept only while someone can see its end. A connection the hub ends because the page
        // has been hidden (a held stream) reports its drop while the page is hidden: by the time the page
        // is visible again the stream is usually back, and the banner is not to have been up all along.
        const onVisibilityChange = () => {
            if (document.hidden) clearPending()
            else startWaiting()
        }
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
            document.removeEventListener('visibilitychange', onVisibilityChange)
            clearPending()
        }
    }, [clearPending, startWaiting])

    return { isReconnecting, reason, reportConnect, reportDisconnect }
}
