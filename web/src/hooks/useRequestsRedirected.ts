import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { ApiClient } from '@/api/client'

const REDIRECT_PROBE_INTERVAL_MS = 60_000

const unsubscribed = () => {}

/** True while something in front of the hub redirects this client's requests. Probes for the end of it. */
export function useRequestsRedirected(api: ApiClient | null): boolean {
    const gate = api?.redirectGate
    const isRedirected = useSyncExternalStore(
        useCallback((listener: () => void) => gate?.subscribe(listener) ?? unsubscribed, [gate]),
        () => gate?.isRedirected() ?? false
    )

    useEffect(() => {
        if (!gate || !isRedirected) return
        const probe = () => {
            if (document.visibilityState !== 'hidden') void gate.probe()
        }
        const timer = setInterval(probe, REDIRECT_PROBE_INTERVAL_MS)
        // The user may be back from signing in in another tab or window.
        document.addEventListener('visibilitychange', probe)
        window.addEventListener('focus', probe)
        return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', probe)
            window.removeEventListener('focus', probe)
        }
    }, [gate, isRedirected])

    return isRedirected
}
