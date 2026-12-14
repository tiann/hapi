import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AuthProxyRedirectError } from '@/api/authProxy'
import { ApiClient, ApiError } from '@/api/client'
import { crossesIdentity, decodeJwtExpMs, decodeJwtIdentityKey, isCloudflareToken } from '@/lib/authIdentity'
import { readCredentialRecord, readLastIdentityKey, readLastIdentityRevision, sharedCredentialOf } from '@/lib/identity-switch'
import type { AuthResponse } from '@/types/api'
import { isAuthRejectionStatus, TELEGRAM_AUTH_DISABLED_MESSAGE, type AuthConnectionFailure } from '@/lib/authConnection'

const AUTH_REQUEST_TIMEOUT_MS = 15_000
export const AUTH_FAILED_MESSAGE = 'Authentication failed'

export type AuthSource =
    | { type: 'telegram'; initData: string }
    | { type: 'accessToken'; token: string }
    | { type: 'cloudflareAccess' }
    | { type: 'passkey'; session: string }

async function authenticateWith(
    client: ApiClient,
    source: AuthSource,
    signal?: AbortSignal
): Promise<AuthResponse> {
    if (source.type === 'cloudflareAccess') {
        return await client.authenticateWithCloudflare(signal ? { signal } : undefined)
    }
    if (source.type === 'passkey') {
        return await client.authenticate({ passkeySession: source.session }, { signal })
    }
    if (source.type === 'telegram') {
        return await client.authenticate({ initData: source.initData }, { signal })
    }
    return await client.authenticate({ accessToken: source.token }, { signal })
}

type AuthErrorKind = 'not_bound' | 'rejected' | 'redirected' | 'transient'

function classifyAuthError(error: unknown): AuthErrorKind {
    if (error instanceof ApiError) {
        if (error.status === 401 && error.code === 'not_bound') {
            return 'not_bound'
        }
        if (isAuthRejectionStatus(error.status)) {
            return 'rejected'
        }
        return 'transient'
    }
    if (error instanceof AuthProxyRedirectError) {
        return 'redirected'
    }
    return 'transient'
}

/** A refusal of the credential itself: 401/403 (and 404 once Access is disabled), not a gateway 400 or a proxy page. */
function isHubCredentialRefusal(error: unknown): boolean {
    return error instanceof ApiError && (error.status === 401 || error.status === 403 || error.status === 404)
}

function getTransientRetryDelayMs(attempt: number, hasToken: boolean): number {
    if (hasToken) {
        return Math.min(15_000, 5_000 * (2 ** Math.min(attempt - 1, 2)))
    }
    return Math.min(15_000, 3_000 * (2 ** Math.min(attempt - 1, 3)))
}

function isTerminalAuthRejection(error: unknown, sourceType: AuthSource['type']): boolean {
    // 401/403 already classify as rejections; only the Cloudflare-only 404
    // (Access disabled) would otherwise be mistaken for a transient failure.
    // Keeping the classifier in charge preserves Telegram's not_bound signal.
    return sourceType === 'cloudflareAccess' && error instanceof ApiError && error.status === 404
}

const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'

function rememberAccessToken(baseUrl: string, accessToken: string): void {
    try {
        localStorage.setItem(`${ACCESS_TOKEN_PREFIX}${baseUrl}`, accessToken)
    } catch {
        // Ignore storage errors (private mode, full quota, etc.)
    }
}

/** Shared sign-in state read when an exchange starts, so a late answer never overrides a newer one. */
export type ExchangeSnapshot = {
    baseUrl: string
    identity: string | null | undefined
    revision: number | undefined
    /** The credential record as stored, or null when the source has none. */
    credentialRecord: string | null
}

function takeExchangeSnapshot(baseUrl: string, source: AuthSource): ExchangeSnapshot {
    const credential = sharedCredentialOf(source.type)
    return {
        baseUrl,
        identity: readLastIdentityKey(baseUrl),
        revision: readLastIdentityRevision(baseUrl),
        credentialRecord: credential ? readCredentialRecord(baseUrl, credential) : null,
    }
}

export type SessionRetirement =
    | { reason: 'switch'; incoming: string | null }
    | { reason: 'sibling' | 'logout' | 'disputed' }
    /** `hubAnswer` is true only when the hub (or the Access edge in front of it) refused the credential; local expiry and proxy responses are not answers. */
    | { reason: 'rejected'; error: Error | string; snapshot: ExchangeSnapshot; hubAnswer: boolean }
    | { reason: 'unbound'; snapshot: ExchangeSnapshot }

export function useAuth(
    authSource: AuthSource | null,
    baseUrl: string,
    options?: {
        onIdentityChange?: (nextIdentity: string | null) => boolean | void
        onRetire?: (event: SessionRetirement) => void
    }
): {
    token: string | null
    user: AuthResponse['user'] | null
    api: ApiClient | null
    isLoading: boolean
    error: string | null
    errorStatus: number | null
    exchangeSnapshot: ExchangeSnapshot | null
    /** The credential record read when the exchange behind the token started. */
    exchangeCredentialRecord: string | null
    needsBinding: boolean
    connectionError: AuthConnectionFailure | null
    retryConnection: () => void
    retireSession: (event: SessionRetirement) => void
    bind: (accessToken: string) => Promise<void>
    retry: (options?: { internal?: boolean }) => Promise<string | null>
    handleSseClosed: () => void
} {
    const [session, setSession] = useState<{
        token: string
        user: AuthResponse['user']
        authSource: AuthSource
        baseUrl: string
        exchangeSnapshot: ExchangeSnapshot | null
        /** The credential record as it was when the exchange behind this session started. */
        credentialRecord: string | null
    } | null>(null)
    const [connectionFailure, setConnectionFailure] = useState<{ source: AuthSource; baseUrl: string; failure: AuthConnectionFailure } | null>(null)
    const connectionError = connectionFailure?.source === authSource && connectionFailure.baseUrl === baseUrl ? connectionFailure.failure : null
    const [isLoading, setIsLoading] = useState<boolean>(false)
    const [authError, setError] = useState<string | Error | null>(null)
    const error = authError instanceof Error ? authError.message : authError
    const errorStatus = authError instanceof ApiError ? authError.status : null
    const [needsBinding, setNeedsBinding] = useState<boolean>(false)
    const [transientRetryTick, setTransientRetryTick] = useState<number>(0)
    const refreshPromiseRef = useRef<Promise<string | null> | null>(null)
    const authAbortRef = useRef<AbortController | null>(null)
    const tokenRef = useRef<string | null>(null)
    const lastRefreshAttemptRef = useRef<number>(0)
    const authEpochRef = useRef<number>(0)
    const transientFailureCountRef = useRef<number>(0)
    const nextTransientRetryAtRef = useRef<number>(0)
    const lastErrorKindRef = useRef<AuthErrorKind | null>(null)
    const activeIdentityRef = useRef<{ key: string | null }>({ key: null })
    const retirementRef = useRef<'reload' | 'reauth' | null>(null)
    const onRetireRef = useRef(options?.onRetire)
    onRetireRef.current = options?.onRetire
    const onIdentityChangeRef = useRef(options?.onIdentityChange)
    onIdentityChangeRef.current = options?.onIdentityChange

    const isCurrentSession =
        session !== null &&
        session.authSource === authSource &&
        session.baseUrl === baseUrl
    const token = isCurrentSession ? session.token : null
    const user = isCurrentSession ? session.user : null
    const exchangeSnapshot = isCurrentSession ? session.exchangeSnapshot : null
    const exchangeCredentialRecord = isCurrentSession ? session.credentialRecord : null

    // Stable reference for auth source to use in effects
    const authSourceRef = useRef(authSource)
    authSourceRef.current = authSource
    tokenRef.current = token

    const cancelRecovery = useCallback(() => {
        authEpochRef.current += 1
        authAbortRef.current?.abort()
        authAbortRef.current = null
        refreshPromiseRef.current = null
    }, [])

    // Retire the entire epoch, including captured API clients and in-flight
    // exchanges. After a rejection, only an explicit user action (retry, sign-in,
    // or a source change) can start a new epoch; internal revalidation cannot.
    const retireSession = useCallback((event: SessionRetirement) => {
        if (retirementRef.current) return
        retirementRef.current = event.reason === 'switch' || event.reason === 'sibling' ? 'reload' : 'reauth'
        cancelRecovery()
        transientFailureCountRef.current = 0
        nextTransientRetryAtRef.current = 0
        lastErrorKindRef.current = null
        // Keep the previous key to detect a different account on manual retry,
        // but never reuse its client handle or an uncommitted boot identity.
        activeIdentityRef.current = { key: event.reason === 'disputed' ? null : activeIdentityRef.current.key }
        tokenRef.current = null
        setSession(null)
        setIsLoading(false)
        setConnectionFailure(null)
        setNeedsBinding(event.reason === 'unbound')
        setError(event.reason === 'rejected' ? event.error : event.reason === 'disputed' ? AUTH_FAILED_MESSAGE : null)
        onRetireRef.current?.(event)
    }, [cancelRecovery])

    const applyAuthenticatedSession = useCallback((
        auth: AuthResponse,
        source: AuthSource,
        snapshot: ExchangeSnapshot | null = null,
        credentialRecord: string | null = null,
    ): boolean => {
        if (retirementRef.current) {
            return false
        }
        const nextIdentity = decodeJwtIdentityKey(auth.token)
        const previousIdentity = activeIdentityRef.current.key
        // Replace the identity handle before exposing the new token. Any proven
        // identity change is a boundary; same-identity refresh is not.
        const identityChanged = crossesIdentity(previousIdentity, nextIdentity)
        if (previousIdentity !== null && identityChanged && onIdentityChangeRef.current?.(nextIdentity) === true) {
            retireSession({ reason: 'switch', incoming: nextIdentity })
            return false
        }
        if (identityChanged) {
            activeIdentityRef.current = { key: nextIdentity }
        }
        tokenRef.current = auth.token
        setSession({ token: auth.token, user: auth.user, authSource: source, baseUrl, exchangeSnapshot: snapshot, credentialRecord })
        setError(null)
        setConnectionFailure(null)
        setNeedsBinding(false)
        return true
    }, [baseUrl, retireSession])

    const refreshAuth = useCallback(async (options?: {
        minTtlMs?: number
        hardFail?: boolean
        force?: boolean
        expectedEpoch?: number
    }): Promise<string | null> => {
        if (retirementRef.current) {
            return null
        }
        const epoch = authEpochRef.current
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== epoch) {
            return null
        }
        const currentSource = authSourceRef.current
        const currentToken = tokenRef.current
        const hadToken = currentToken !== null
        if (!currentSource) {
            return null
        }

        const expMs = currentToken ? decodeJwtExpMs(currentToken) : null
        const minTtlMs = options?.minTtlMs ?? 0
        const now = Date.now()
        const ttlMs = expMs ? expMs - now : null
        const needsRefreshForTtl = ttlMs !== null && ttlMs <= minTtlMs
        if (!options?.force && ttlMs !== null && ttlMs > minTtlMs) {
            return currentToken
        }
        if (!options?.force && !needsRefreshForTtl && now - lastRefreshAttemptRef.current < 15_000) {
            return currentToken
        }
        if (refreshPromiseRef.current) {
            return await refreshPromiseRef.current
        }

        const run = async () => {
            lastRefreshAttemptRef.current = now
            const controller = new AbortController()
            authAbortRef.current = controller
            let timedOut = false
            const timeout = setTimeout(() => { timedOut = true; controller.abort() }, AUTH_REQUEST_TIMEOUT_MS)
            const exchangeStart = takeExchangeSnapshot(baseUrl, currentSource)
            let startIdentity = exchangeStart.identity
            let startRevision = exchangeStart.revision
            try {
                const client = new ApiClient('', { baseUrl })
                let auth = await authenticateWith(client, currentSource, controller.signal)
                if (controller.signal.aborted) throw controller.signal.reason
                if (authEpochRef.current !== epoch || retirementRef.current) {
                    return null
                }
                if (currentSource.type === 'cloudflareAccess') {
                    // If another tab validated a different identity while this
                    // exchange was in flight, revalidate against the current
                    // Access cookie so a delayed response cannot restore an
                    // older push audience.
                    for (let attempt = 0; attempt < 2; attempt += 1) {
                        const nextIdentity = decodeJwtIdentityKey(auth.token)
                        const currentShared = readLastIdentityKey(baseUrl)
                        const currentRev = readLastIdentityRevision(baseUrl)
                        const sharedMoved = currentShared !== startIdentity || currentRev !== startRevision
                        if (nextIdentity === null || !sharedMoved || currentShared === nextIdentity) {
                            break
                        }
                        startIdentity = currentShared
                        startRevision = currentRev
                        auth = await authenticateWith(client, currentSource, controller.signal)
                        if (controller.signal.aborted) throw controller.signal.reason
                        if (authEpochRef.current !== epoch || retirementRef.current) {
                            return null
                        }
                    }
                    const finalIdentity = decodeJwtIdentityKey(auth.token)
                    const finalShared = readLastIdentityKey(baseUrl)
                    const finalRev = readLastIdentityRevision(baseUrl)
                    if (
                        finalIdentity !== null
                        && (finalShared !== startIdentity || finalRev !== startRevision)
                        && finalShared !== finalIdentity
                    ) {
                        if (!tokenRef.current) retireSession({ reason: 'disputed' })
                        return null
                    }
                }
                transientFailureCountRef.current = 0
                nextTransientRetryAtRef.current = 0
                lastErrorKindRef.current = null
                const snapshot = currentSource.type === 'cloudflareAccess'
                    ? { ...exchangeStart, identity: startIdentity, revision: startRevision }
                    : null
                const applied = applyAuthenticatedSession(auth, currentSource, snapshot, exchangeStart.credentialRecord)
                setTransientRetryTick(0)
                return applied ? auth.token : null
            } catch (error) {
                if (authEpochRef.current !== epoch || retirementRef.current) {
                    return null
                }
                if (controller.signal.aborted && !timedOut) return tokenRef.current
                setConnectionFailure(null)
                // A Cloudflare Access session that was disabled mid-flight (404),
                // like a revoked one (401/403), is terminal rather than transient.
                const terminal = isTerminalAuthRejection(error, currentSource.type)
                const kind = controller.signal.aborted ? 'transient' : terminal ? 'rejected' : classifyAuthError(error)
                lastErrorKindRef.current = kind

                const snapshot = { ...exchangeStart, identity: startIdentity, revision: startRevision }
                if (currentSource.type === 'telegram' && kind === 'not_bound') {
                    if (hadToken) {
                        retireSession({ reason: 'unbound', snapshot })
                    } else {
                        transientFailureCountRef.current = 0
                        nextTransientRetryAtRef.current = 0
                        setError(null)
                        setNeedsBinding(true)
                    }
                    return null
                }

                if (kind === 'rejected') {
                    // The hub's answer for this credential is final whether or
                    // not this tab held a session: every tab signed in through
                    // the same credential has to follow it.
                    const showHubError = options?.hardFail || currentSource.type === 'cloudflareAccess'
                        || isCloudflareToken(currentToken ?? '')
                    const expired = currentSource.type === 'telegram'
                        ? 'Session expired. Reopen the Mini App from Telegram.'
                        : 'Session expired. Please login again.'
                    const hubError = error instanceof Error ? error : 'Auth failed'
                    retireSession({
                        reason: 'rejected', snapshot,
                        hubAnswer: isHubCredentialRefusal(error),
                        error: showHubError ? hubError
                            : hadToken ? expired
                            : error instanceof Error ? error.message : 'Auth failed',
                    })
                    return null
                }

                if (kind === 'redirected') {
                    transientFailureCountRef.current = 0
                    nextTransientRetryAtRef.current = 0
                    setTransientRetryTick(0)
                    const isExpired = expMs !== null ? Date.now() >= expMs : false
                    const message = error instanceof Error ? error.message : 'Auth failed'
                    if (hadToken && (isExpired || options?.hardFail)) {
                        retireSession({ reason: 'rejected', snapshot, error: message, hubAnswer: false })
                    } else if (!hadToken) {
                        tokenRef.current = null
                        setSession(null)
                        setNeedsBinding(false)
                        setError(message)
                    }
                    return null
                }

                // Transient network / gateway failure: schedule bounded retries.
                // Preserve an active session even past JWT expMs so flaky networks
                // do not dump authenticated users onto the login prompt.
                setConnectionFailure({ source: currentSource, baseUrl, failure: error instanceof ApiError && (!controller.signal.aborted || !isAuthRejectionStatus(error.status)) ? { status: error.status,
                    ...(error.status === 503 && error.code === TELEGRAM_AUTH_DISABLED_MESSAGE ? { diagnostic: TELEGRAM_AUTH_DISABLED_MESSAGE } : {}) } : {} })
                const attempt = transientFailureCountRef.current + 1
                transientFailureCountRef.current = attempt
                const retryDelayMs = getTransientRetryDelayMs(attempt, hadToken)
                // Cloudflare-derived sessions must not exchange more often than
                // the 15s scheduled floor, even while backing off from a failure.
                nextTransientRetryAtRef.current = Date.now()
                    + (isCloudflareToken(currentToken ?? '') ? Math.max(15_000, retryDelayMs) : retryDelayMs)
                setTransientRetryTick((tick) => tick + 1)
                if (!hadToken) {
                    setNeedsBinding(false)
                    setError(error instanceof Error ? error.message : 'Auth failed')
                }
                return null
            } finally {
                clearTimeout(timeout)
                if (authAbortRef.current === controller) authAbortRef.current = null
            }
        }

        const refreshPromise = run()
        refreshPromiseRef.current = refreshPromise

        try {
            return await refreshPromise
        } finally {
            if (refreshPromiseRef.current === refreshPromise) {
                refreshPromiseRef.current = null
            }
        }
    }, [baseUrl, applyAuthenticatedSession, retireSession])

    const bind = useCallback(async (accessToken: string) => {
        if (retirementRef.current === 'reload' || (retirementRef.current && !needsBinding)) return
        const currentSource = authSourceRef.current
        if (!currentSource || currentSource.type !== 'telegram') {
            setError('Binding is only supported in Telegram.')
            return
        }

        retirementRef.current = null
        const epoch = authEpochRef.current
        setIsLoading(true)
        setError(null)
        setConnectionFailure(null)
        try {
            const client = new ApiClient('', { baseUrl })
            const auth = await client.bind({ initData: currentSource.initData, accessToken })
            if (authEpochRef.current !== epoch) {
                return
            }
            transientFailureCountRef.current = 0
            nextTransientRetryAtRef.current = 0
            lastErrorKindRef.current = null
            refreshPromiseRef.current = null
            setTransientRetryTick(0)
            applyAuthenticatedSession(auth, currentSource)
            // Persist the CLI access token so Settings → Companion pairing QR
            // can encode the same long-lived token in the deeplink. The PWA
            // already does this for browser/CLI logins via useAuthSource.
            rememberAccessToken(baseUrl, accessToken)
        } catch (error) {
            if (authEpochRef.current === epoch) {
                setError(error instanceof Error ? error.message : 'Binding failed')
            }
            throw error
        } finally {
            if (authEpochRef.current === epoch) {
                setIsLoading(false)
            }
        }
    }, [baseUrl, applyAuthenticatedSession, needsBinding])

    // Only an explicit user action may leave a rejected ('reauth') retirement.
    // Internal revalidation passes `internal` and never revives a retired tab.
    const retry = useCallback(async (options?: { internal?: boolean }): Promise<string | null> => {
        if (retirementRef.current === 'reload' || !authSourceRef.current) {
            return null
        }
        if (options?.internal && retirementRef.current) {
            return null
        }
        retirementRef.current = null
        setIsLoading(true)
        setError(null)
        setNeedsBinding(false)
        try {
            return await refreshAuth({ force: true })
        } finally {
            setIsLoading(false)
        }
    }, [refreshAuth])

    // Read the live token without remounting consumers on same-identity refreshes.
    const hasToken = token !== null
    const clientIdentity = activeIdentityRef.current
    const api = useMemo(() => {
        if (!hasToken) {
            return null
        }
        const clientEpoch = authEpochRef.current
        const isCurrentClient = () => authEpochRef.current === clientEpoch && activeIdentityRef.current === clientIdentity
        return new ApiClient(tokenRef.current ?? '', {
            baseUrl,
            getToken: () => isCurrentClient() ? tokenRef.current : null,
            onUnauthorized: async () => {
                if (!isCurrentClient()) return null
                const refreshed = await refreshAuth({ force: true, expectedEpoch: clientEpoch })
                return isCurrentClient() ? refreshed : null
            }
        })
    }, [baseUrl, refreshAuth, hasToken, clientIdentity])

    useEffect(() => {
        cancelRecovery()
        const epoch = authEpochRef.current
        authSourceRef.current = authSource
        tokenRef.current = null
        lastRefreshAttemptRef.current = 0
        transientFailureCountRef.current = 0
        nextTransientRetryAtRef.current = 0
        lastErrorKindRef.current = null
        setTransientRetryTick(0)
        setSession(null)
        setError(null)
        setConnectionFailure(null)
        setNeedsBinding(false)

        if (retirementRef.current === 'reauth') retirementRef.current = null
        if (!authSource || retirementRef.current) {
            setIsLoading(false)
            return cancelRecovery
        }

        setIsLoading(true)
        void refreshAuth({ force: true }).finally(() => {
            if (authEpochRef.current === epoch) {
                setIsLoading(false)
            }
        })

        return cancelRecovery
    }, [authSource, baseUrl, cancelRecovery, refreshAuth])

    useEffect(() => {
        if (!authSource || retirementRef.current) {
            return
        }

        const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden'
        let delayMs: number | null = null

        if (!token) {
            if (transientFailureCountRef.current <= 0 || isHidden) {
                return
            }
            delayMs = Math.max(0, nextTransientRetryAtRef.current - Date.now())
        } else if (transientFailureCountRef.current > 0) {
            if (isHidden) {
                return
            }
            delayMs = Math.max(0, nextTransientRetryAtRef.current - Date.now())
        } else {
            const expMs = decodeJwtExpMs(token)
            if (!expMs) {
                return
            }
            delayMs = Math.max(0, expMs - 60_000 - Date.now())
            // Cloudflare-derived JWTs expire with the Access assertion, so the
            // final-60s window can otherwise schedule 0 on every changed token
            // and loop the login endpoint. Bound scheduled CF refreshes to 15s;
            // forced refreshes (401, retry, SSE close) remain immediate.
            if (isCloudflareToken(token)) {
                delayMs = Math.max(delayMs, 15_000)
            }
        }

        const epoch = authEpochRef.current
        const timeout = setTimeout(() => {
            void refreshAuth({ force: true }).then((refreshed) => {
                if (isHidden || refreshed || authEpochRef.current !== epoch) {
                    return
                }
                if (!token) {
                    return
                }
                const expMs = decodeJwtExpMs(token)
                if (!expMs || !isCloudflareToken(token)) {
                    return
                }
                // Transient failures are retried by the single scheduling effect
                // above; this callback only retires an assertion that already expired.
                if (Date.now() >= expMs && tokenRef.current === token) {
                    retireSession({
                        reason: 'rejected',
                        hubAnswer: false,
                        snapshot: takeExchangeSnapshot(baseUrl, authSource),
                        error: authSource.type === 'telegram'
                            ? 'Session expired. Reopen the Mini App from Telegram.'
                            : 'Session expired. Please login again.',
                    })
                }
            })
        }, delayMs)

        return () => {
            clearTimeout(timeout)
        }
    }, [authSource, baseUrl, refreshAuth, retireSession, token, transientRetryTick])

    useEffect(() => {
        if (!authSource) {
            return
        }

        const handleActive = () => {
            if (transientFailureCountRef.current > 0) {
                void refreshAuth({ force: true })
                return
            }
            if (lastErrorKindRef.current === 'rejected' || lastErrorKindRef.current === 'not_bound') {
                return
            }
            void refreshAuth({ minTtlMs: 60_000 })
        }

        const handleOnline = () => {
            if (transientFailureCountRef.current > 0 || !tokenRef.current) {
                if (
                    lastErrorKindRef.current === 'rejected' ||
                    lastErrorKindRef.current === 'not_bound' ||
                    lastErrorKindRef.current === 'redirected'
                ) {
                    return
                }
                void refreshAuth({ force: true })
                return
            }
            void refreshAuth({ minTtlMs: 60_000 })
        }

        const handleVisibilityChange = () => {
            if (document.visibilityState === 'visible') {
                handleActive()
            }
        }

        window.addEventListener('focus', handleActive)
        window.addEventListener('online', handleOnline)
        document.addEventListener('visibilitychange', handleVisibilityChange)

        return () => {
            window.removeEventListener('focus', handleActive)
            window.removeEventListener('online', handleOnline)
            document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
    }, [authSource, refreshAuth])

    const handleSseClosed = useCallback(() => {
        if (retirementRef.current || !authSourceRef.current || !tokenRef.current) {
            return
        }
        const now = Date.now()
        if (transientFailureCountRef.current > 0) {
            if (now < nextTransientRetryAtRef.current) {
                return
            }
            void refreshAuth({ force: true })
            return
        }
        const expMs = decodeJwtExpMs(tokenRef.current)
        if (expMs !== null && expMs - now <= 60_000) {
            void refreshAuth({ force: true })
            return
        }
        if (now - lastRefreshAttemptRef.current >= 15_000) {
            void refreshAuth({ force: true })
        }
    }, [refreshAuth])

    const retryConnection = useCallback(() => {
        if (retirementRef.current) return
        const epoch = authEpochRef.current
        const retry = () => { void refreshAuth({ force: true, expectedEpoch: epoch }) }
        const pending = refreshPromiseRef.current
        if (pending) {
            authAbortRef.current?.abort()
            void pending.then(retry, retry)
        } else retry()
    }, [refreshAuth])
    return { token, user, api, isLoading, error, errorStatus, exchangeSnapshot, exchangeCredentialRecord, needsBinding, connectionError, retryConnection, retireSession, bind, retry, handleSseClosed }
}
