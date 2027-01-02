import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AuthProxyRedirectError } from '@/api/authProxy'
import type { ApiClient } from '@/api/client'
import { getSafeLocalStorage } from '@/lib/swStaticCache'

// Each probe can start a gateway login, and its cookies stay for about ten minutes.
const REDIRECT_PROBE_INTERVAL_MS = 30_000

const unsubscribed = () => {}

const isRecent = (at: number) => Math.abs(Date.now() - at) < REDIRECT_PROBE_INTERVAL_MS

function setLastProbeAt(key: string, at: number): void {
    try {
        getSafeLocalStorage()?.setItem(key, String(at))
    } catch {
        // Full or blocked storage: this window keeps to its own interval.
    }
}

/** All windows of a browser share the gateway's cookies, so they also share the interval. */
async function claimProbe(key: string): Promise<boolean> {
    const claim = () => {
        if (isRecent(Number(getSafeLocalStorage()?.getItem(key) ?? 0))) return false
        setLastProbeAt(key, Date.now())
        return true
    }
    // Missing on plain HTTP, and refused where the browser blocks storage
    return navigator.locks ? await navigator.locks.request(key, claim).catch(claim) : claim()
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
        const timer = setInterval(async () => {
            if (document.visibilityState === 'hidden' || isRecent(lastAttemptAt) || !await claimProbe(key)) return
            lastAttemptAt = Date.now()
            // Lets the other windows follow at once, even if this one still cannot renew its token.
            await gate.probe(() => setLastProbeAt(key, 0))
        }, 1_000)
        return () => {
            clearInterval(timer)
            if (gate.isRedirected()) return
            void queryClient.invalidateQueries({ predicate: query => query.state.error instanceof AuthProxyRedirectError })
        }
    }, [gate, isRedirected, queryClient])

    return isRedirected
}
