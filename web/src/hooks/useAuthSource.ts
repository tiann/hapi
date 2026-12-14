import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getTelegramWebApp, isTelegramEnvironment } from './useTelegram'
import type { AuthSource } from './useAuth'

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

export function useAuthSource(baseUrl: string): {
    authSource: AuthSource | null
    isLoading: boolean
    isTelegram: boolean
    setAccessToken: (token: string) => void
    setPasskeySession: (session: string) => void
    clearAuth: () => void
} {
    const [authSource, setAuthSource] = useState<AuthSource | null>(null)
    const [isLoading, setIsLoading] = useState(true)
    const [isTelegram, setIsTelegram] = useState(false)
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

        const telegramInitData = ignoreLaunchCredentialsRef.current ? null : getTelegramInitData()

        if (telegramInitData) {
            // Telegram Mini App environment
            setAuthSource({ type: 'telegram', initData: telegramInitData })
            setIsTelegram(true)
            setIsLoading(false)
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

        // Check if we're in a Telegram environment before polling
        if (ignoreLaunchCredentialsRef.current || !isTelegramEnvironment()) {
            // Plain browser: try Cloudflare Access silently on the page's own origin (the only one that
            // receives the Access cookie); a failure falls back to the login prompt
            if (!ignoreLaunchCredentialsRef.current && baseUrl === window.location.origin) {
                setAuthSource({ type: 'cloudflareAccess' })
            }
            setIsLoading(false)
            return
        }

        // Telegram environment detected - poll for delayed initData
        // Telegram WebApp SDK may initialize slightly after page mount
        const maxRetries = 20
        const retryInterval = 250 // ms

        const interval = setInterval(() => {
            if (ignoreLaunchCredentialsRef.current) { clearInterval(interval); return }
            retryCountRef.current += 1
            const initData = getTelegramInitData()

            if (initData) {
                setAuthSource({ type: 'telegram', initData })
                setIsTelegram(true)
                setIsLoading(false)
                clearInterval(interval)
            } else if (retryCountRef.current >= maxRetries) {
                // Give up - show login prompt for browser access
                setIsLoading(false)
                clearInterval(interval)
            }
        }, retryInterval)

        return () => {
            clearInterval(interval)
        }
    }, [accessTokenKey, passkeySessionKey, baseUrl])

    const setAccessToken = useCallback((token: string) => {
        storeAccessToken(accessTokenKey, token)
        clearStoredAccessToken(passkeySessionKey)
        setAuthSource({ type: 'accessToken', token })
    }, [accessTokenKey, passkeySessionKey])

    const setPasskeySession = useCallback((session: string) => {
        // A stored access token would take precedence on the next load; drop it
        // so a stale/rotated token cannot shadow the passkey session.
        clearStoredAccessToken(accessTokenKey)
        storeAccessToken(passkeySessionKey, session)
        setAuthSource({ type: 'passkey', session })
    }, [accessTokenKey, passkeySessionKey])

    const clearAuth = useCallback(() => {
        // An explicit sign-out must not replay a launch credential on a new hub.
        ignoreLaunchCredentialsRef.current = true
        setIsLoading(false)
        clearStoredAccessToken(accessTokenKey)
        clearStoredAccessToken(passkeySessionKey)
        setAuthSource(null)
    }, [accessTokenKey, passkeySessionKey])

    return {
        authSource,
        isLoading,
        isTelegram,
        setAccessToken,
        setPasskeySession,
        clearAuth
    }
}
