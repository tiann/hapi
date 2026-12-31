import { useCallback, useEffect, useSyncExternalStore } from 'react'
import type { ApiClient } from '@/api/client'

const unsubscribed = () => {}

/** True while something in front of the hub redirects this client's requests. */
export function useRequestsRedirected(api: ApiClient | null): boolean {
    const gate = api?.redirectGate
    const isRedirected = useSyncExternalStore(
        useCallback((listener: () => void) => gate?.subscribe(listener) ?? unsubscribed, [gate]),
        () => gate?.isRedirected() ?? false
    )

    useEffect(() => {
        if (!api || !isRedirected) return
        // The user may be back from signing in in another tab.
        const onVisibilityChange = () => {
            if (document.visibilityState !== 'visible') return
            api.redirectGate.allowProbe()
            api.getFeatures().catch(() => {})
        }
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => document.removeEventListener('visibilitychange', onVisibilityChange)
    }, [api, isRedirected])

    return isRedirected
}
