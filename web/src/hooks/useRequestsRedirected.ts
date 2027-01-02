import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AuthProxyRedirectError } from '@/api/authProxy'
import type { ApiClient } from '@/api/client'
import { getSafeLocalStorage } from '@/lib/swStaticCache'

// Each probe can start a gateway login, and its cookies stay for about ten minutes.
const REDIRECT_PROBE_INTERVAL_MS = 30_000

const unsubscribed = () => {}

// All windows of a browser share the gateway's cookies, so they also share the interval.
function lastProbeAt(key: string): number {
    return Number(getSafeLocalStorage()?.getItem(key) ?? 0)
}

function setLastProbeAt(key: string, at: number): void {
    try {
        getSafeLocalStorage()?.setItem(key, String(at))
    } catch {
        // Full or blocked storage: this window keeps to its own interval.
    }
}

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
        const key = `hapi_redirect_probe_at::${gate.options.probeUrl}`
        let lastAttemptAt = Date.now()
        // Ticks often so that a tab that was hidden for longer probes right after the user returns.
        const timer = setInterval(() => {
            const now = Date.now()
            const isRecent = (at: number) => Math.abs(now - at) < REDIRECT_PROBE_INTERVAL_MS
            if (document.visibilityState === 'hidden' || isRecent(lastAttemptAt) || isRecent(lastProbeAt(key))) return
            lastAttemptAt = now
            setLastProbeAt(key, now)
            void gate.probe().then(() => {
                // Lets the other windows follow at once.
                if (!gate.isRedirected()) setLastProbeAt(key, 0)
            })
        }, 1_000)
        return () => {
            clearInterval(timer)
            if (gate.isRedirected()) return
            void queryClient.invalidateQueries({ predicate: query => query.state.error instanceof AuthProxyRedirectError })
        }
    }, [gate, isRedirected, queryClient])

    return isRedirected
}
