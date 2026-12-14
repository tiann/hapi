import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getTelegramWebApp, isTelegramEnvironment } from './useTelegram'
import type { AuthSource } from './useAuth'
import { readCredentialRecord, recordCredentialRefusal } from '@/lib/identity-switch'

const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'
const PASSKEY_SESSION_PREFIX = 'hapi_passkey_session::'

function getTelegramInitData(): string | null {
    const tg = getTelegramWebApp()
    if (tg?.initData) {
        return tg.initData
    }

    // Fallback: check URL parameters (for testing or alternative flows)
    const query = new URLSearchParams(window.location.search)
    const tgWebAppData = query.get('tgWebAppData')
    if (tgWebAppData) {
        return tgWebAppData
    }

    const initData = query.get('initData')
    return initData || null
}

function getTokenFromUrlParams(): string | null {
    if (typeof window === 'undefined') return null
    const hash = new URLSearchParams(window.location.hash.slice(1))
    if (hash.has('token')) {
        return hash.get('token') || null
    }
    const query = new URLSearchParams(window.location.search)
    return query.get('token') || null
}

function getAccessTokenKey(baseUrl: string): string {
    return `${ACCESS_TOKEN_PREFIX}${baseUrl}`
}

function getPasskeySessionKey(baseUrl: string): string {
    return `${PASSKEY_SESSION_PREFIX}${baseUrl}`
}

function getStoredAccessToken(key: string): string | null {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

function storeAccessToken(key: string, token: string): void {
    try {
        localStorage.setItem(key, token)
    } catch {
        // Ignore storage errors
    }
}

function clearStoredAccessToken(key: string): void {
    try {
        localStorage.removeItem(key)
    } catch {
        // Ignore storage errors
    }
}

type CloudflareDiscovery = boolean | 'error' | 'redirected' | 'disabled'

const CLOUDFLARE_DISCOVERY_TIMEOUT_MS = 5000

function isSameOriginHub(baseUrl: string): boolean {
    if (typeof window === 'undefined') return false
    try {
        return new URL(baseUrl).origin === window.location.origin
    } catch {
        return false
    }
}

/**
 * Discover whether the hub is reachable through a configured Cloudflare
 * Access edge. Only same-origin hub requests are eligible. A definitive
 * absence (404 or a body without the capability) returns false, and only an
 * explicit `cloudflareAccess: false` returns 'disabled'; network failures and
 * timeouts return 'error' so callers can avoid treating them as sign-out. An
 * opaque redirect carries no capability answer from the hub, so it returns
 * 'redirected' instead of confirming Cloudflare Access.
 */
async function discoverCloudflareAccess(baseUrl: string, timeoutMs: number): Promise<CloudflareDiscovery> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
        const response = await fetch(`${baseUrl}/api/auth/methods`, {
            signal: controller.signal,
            redirect: 'manual',
            headers: { 'cache-control': 'no-store' }
        })
        if (response.type === 'opaqueredirect') return 'redirected'
        // A 404 is an older hub without the capability, which is a definitive
        // answer. Other failures are transient and must not count as sign-out.
        if (!response.ok) return response.status === 404 ? false : 'error'
        const data = await response.json() as { cloudflareAccess?: unknown } | null
        if (data?.cloudflareAccess === false) return 'disabled'
        return data?.cloudflareAccess === true
    } catch {
        return 'error'
    } finally {
        clearTimeout(timer)
    }
}

export function useAuthSource(baseUrl: string): {
    authSource: AuthSource | null
    isLoading: boolean
    isTelegram: boolean
    signedOut: boolean
    discoveryFailed: boolean
    /** Discovery was redirected before the hub answered, so the capability is unconfirmed. */
    discoveryRedirected: boolean
    setAccessToken: (token: string) => void
    setPasskeySession: (session: string) => void
    clearAuth: () => void
} {
    const [authSource, setAuthSource] = useState<AuthSource | null>(null)
    const [isLoading, setIsLoading] = useState(true)
    const [isTelegram, setIsTelegram] = useState(false)
    const [signedOut, setSignedOut] = useState(false)
    const [discoveryFailed, setDiscoveryFailed] = useState(false)
    const [discoveryRedirected, setDiscoveryRedirected] = useState(false)
    const retryCountRef = useRef(0)
    const ignoreLaunchCredentialsRef = useRef(false)
    const accessTokenKey = useMemo(() => getAccessTokenKey(baseUrl), [baseUrl])
    const passkeySessionKey = useMemo(() => getPasskeySessionKey(baseUrl), [baseUrl])

    // Initialize auth source on mount, with retry for delayed Telegram initData
    useEffect(() => {
        retryCountRef.current = 0
        setAuthSource(null)
        setIsTelegram(false)
        setIsLoading(true)
        setSignedOut(false)
        setDiscoveryFailed(false)
        setDiscoveryRedirected(false)

        let cancelled = false
        let committed = false
        let telegramInterval: ReturnType<typeof setInterval> | null = null
        let discoveryTimer: ReturnType<typeof setTimeout> | null = null
        let pollingStarted = false
        let pollingExhausted = false
        let pendingCloudflare = false

        const cleanup = () => {
            cancelled = true
            if (telegramInterval) clearInterval(telegramInterval)
            if (discoveryTimer) clearTimeout(discoveryTimer)
        }

        const setTelegram = (initData: string) => {
            if (cancelled || committed || ignoreLaunchCredentialsRef.current) return
            committed = true
            // A proven auth source supersedes a failed Access discovery: boot
            // reconciliation and the push audience must settle against it.
            setDiscoveryFailed(false)
            setDiscoveryRedirected(false)
            setAuthSource({ type: 'telegram', initData })
            setIsTelegram(true)
            setIsLoading(false)
            setSignedOut(false)
        }
        const setCloudflare = () => {
            if (cancelled || committed || ignoreLaunchCredentialsRef.current) return
            committed = true
            setAuthSource({ type: 'cloudflareAccess' })
            setIsLoading(false)
            setSignedOut(false)
        }
        const setManual = () => {
            if (cancelled) return
            setIsLoading(false)
        }

        const startTelegramPolling = () => {
            if (pollingStarted || cancelled) return
            pollingStarted = true

            // Telegram environment detected - poll for delayed initData
            // Telegram WebApp SDK may initialize slightly after page mount
            const maxRetries = 20
            const retryInterval = 250 // ms

            telegramInterval = setInterval(() => {
                if (ignoreLaunchCredentialsRef.current) {
                    if (telegramInterval) clearInterval(telegramInterval)
                    setManual()
                    return
                }
                retryCountRef.current += 1
                const initData = getTelegramInitData()

                if (initData) {
                    setTelegram(initData)
                    if (telegramInterval) clearInterval(telegramInterval)
                } else if (retryCountRef.current >= maxRetries) {
                    // Give up - a Cloudflare discovery that resolved first is
                    // the fallback; otherwise show the login prompt.
                    pollingExhausted = true
                    if (telegramInterval) clearInterval(telegramInterval)
                    if (pendingCloudflare) {
                        setCloudflare()
                    } else {
                        setManual()
                    }
                }
            }, retryInterval)
        }

        const afterDiscovery = () => {
            if (cancelled) return
            // An explicit sign-out must not replay a launch credential.
            if (ignoreLaunchCredentialsRef.current) {
                setManual()
                return
            }
            // Check if we're in a Telegram environment before polling
            if (!isTelegramEnvironment()) {
                // Plain browser - show login prompt
                setManual()
                return
            }
            startTelegramPolling()
        }

        const telegramInitData = ignoreLaunchCredentialsRef.current ? null : getTelegramInitData()

        if (telegramInitData) {
            // Telegram Mini App environment
            setTelegram(telegramInitData)
            return
        }

        // Check for URL token parameter (for direct access links)
        const urlToken = ignoreLaunchCredentialsRef.current ? null : getTokenFromUrlParams()
        if (urlToken) {
            storeAccessToken(accessTokenKey, urlToken) // Save to localStorage for refresh
            setAuthSource({ type: 'accessToken', token: urlToken })
            setIsLoading(false)
            return
        }

        // Check for stored access token as fallback
        const storedToken = getStoredAccessToken(accessTokenKey)
        if (storedToken) {
            setAuthSource({ type: 'accessToken', token: storedToken })
            setIsLoading(false)
            return
        }

        // Then a previous passkey sign-in (stores no CLI token in the browser)
        const storedPasskeySession = getStoredAccessToken(passkeySessionKey)
        if (storedPasskeySession) {
            setAuthSource({ type: 'passkey', session: storedPasskeySession })
            setIsLoading(false)
            return
        }

        // Cloudflare Access discovery - same-origin hub requests only, bounded
        // to 5s. Older hubs (404), disabled capability, network failures and
        // cross-origin hubs all fall through to the existing manual login.
        if (ignoreLaunchCredentialsRef.current || !isSameOriginHub(baseUrl)) {
            afterDiscovery()
            return cleanup
        }

        if (isTelegramEnvironment()) {
            // Telegram keeps its delayed polling flow; an immediate initData
            // always wins over a concurrent discovery result.
            startTelegramPolling()
        }

        let discoveryDone = false
        const accessRecordAtStart = readCredentialRecord(baseUrl, 'access')
        const finishDiscovery = (available: CloudflareDiscovery) => {
            if (cancelled || discoveryDone || committed) return
            discoveryDone = true
            if (discoveryTimer) clearTimeout(discoveryTimer)
            // The hub explicitly says Access is off (a 404 or a loose body
            // proves nothing about the Access session): tabs still signed in through the
            // Access session must follow, while this tab offers manual login.
            if (available === 'disabled') recordCredentialRefusal(baseUrl, 'access', accessRecordAtStart)
            // A failed discovery is not proof of sign-out: another tab may
            // still hold a valid audience for this hub.
            if (available === 'error' || available === 'redirected') setDiscoveryFailed(true)
            // The redirect hides the hub's answer; the generic proxy sign-in
            // lets the browser follow it, and the next discovery either
            // confirms the capability or shows the manual login.
            if (available === 'redirected' && !ignoreLaunchCredentialsRef.current) setDiscoveryRedirected(true)
            if (available === false || available === 'disabled' || available === 'error' || available === 'redirected'
                || ignoreLaunchCredentialsRef.current) {
                afterDiscovery()
                return
            }
            if (isTelegramEnvironment()) {
                // Telegram outranks Cloudflare even when its initData arrives
                // late: hold the discovery result until the polling window
                // closes, then commit Telegram or fall back to Cloudflare.
                if (pollingExhausted) {
                    setCloudflare()
                } else {
                    pendingCloudflare = true
                }
                return
            }
            setCloudflare()
        }
        discoveryTimer = setTimeout(() => finishDiscovery('error'), CLOUDFLARE_DISCOVERY_TIMEOUT_MS)
        void discoverCloudflareAccess(baseUrl, CLOUDFLARE_DISCOVERY_TIMEOUT_MS)
            .then(finishDiscovery)
            .catch(() => finishDiscovery('error'))

        return cleanup
    }, [accessTokenKey, baseUrl, passkeySessionKey])

    const setAccessToken = useCallback((token: string) => {
        storeAccessToken(accessTokenKey, token)
        clearStoredAccessToken(passkeySessionKey)
        // A proven sign-in supersedes a failed Access discovery.
        setDiscoveryFailed(false)
        setDiscoveryRedirected(false)
        setAuthSource({ type: 'accessToken', token })
        setSignedOut(false)
    }, [accessTokenKey, passkeySessionKey])

    const setPasskeySession = useCallback((session: string) => {
        // A stored access token would take precedence on the next load; drop it
        // so a stale/rotated token cannot shadow the passkey session.
        clearStoredAccessToken(accessTokenKey)
        storeAccessToken(passkeySessionKey, session)
        // A proven sign-in supersedes a failed Access discovery.
        setDiscoveryFailed(false)
        setDiscoveryRedirected(false)
        setAuthSource({ type: 'passkey', session })
        setSignedOut(false)
    }, [accessTokenKey, passkeySessionKey])

    const clearAuth = useCallback(() => {
        // An explicit sign-out must not replay a launch credential on a new hub.
        ignoreLaunchCredentialsRef.current = true
        setIsLoading(false)
        clearStoredAccessToken(accessTokenKey)
        clearStoredAccessToken(passkeySessionKey)
        // A proven sign-out supersedes a failed Access discovery.
        setDiscoveryFailed(false)
        setDiscoveryRedirected(false)
        setAuthSource(null)
        setSignedOut(true)
    }, [accessTokenKey, passkeySessionKey])

    return {
        authSource,
        isLoading,
        isTelegram,
        signedOut,
        discoveryFailed,
        discoveryRedirected,
        setAccessToken,
        setPasskeySession,
        clearAuth
    }
}
