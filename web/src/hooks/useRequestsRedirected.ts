import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AuthProxyRedirectError } from '@/api/authProxy'
import type { ApiClient } from '@/api/client'

// Each probe can start a gateway login, and its cookies stay for about ten minutes.
const REDIRECT_PROBE_INTERVAL_MS = 30_000

const unsubscribed = () => {}

/**
 * True while something in front of the hub redirects this client's requests. Probes for the end of
 * it, and then loads what failed in the meantime.
 */
export function useRequestsRedirected(api: ApiClient | null): boolean {
    const queryClient = useQueryClient()
    const gate = api?.redirectGate
    const isRedirected = useSyncExternalStore(
        useCallback((listener: () => void) => gate?.subscribe(listener) ?? unsubscribed, [gate]),
        () => gate?.isRedirected() ?? false
    )

    useEffect(() => {
        if (!gate || !isRedirected) return
        let lastAttemptAt = Date.now()
        // Ticks often so that a tab that was hidden for longer probes right after the user returns.
        const timer = setInterval(() => {
            if (document.visibilityState === 'hidden' || Date.now() - lastAttemptAt < REDIRECT_PROBE_INTERVAL_MS) return
            lastAttemptAt = Date.now()
            void gate.probe()
        }, 1_000)
        return () => {
            clearInterval(timer)
            if (gate.isRedirected()) return
            void queryClient.invalidateQueries({ predicate: query => query.state.error instanceof AuthProxyRedirectError })
        }
    }, [gate, isRedirected, queryClient])

    return isRedirected
}
