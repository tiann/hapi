import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Outlet, useLocation, useMatchRoute, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { getTelegramWebApp, isTelegramApp } from '@/hooks/useTelegram'
import { initializeChatSurfaceColors } from '@/hooks/useChatSurfaceColors'
import { initializeTheme } from '@/hooks/useTheme'
import { initializeThemeColors } from '@/hooks/useThemeColors'
import { useAuth } from '@/hooks/useAuth'
import { useOnlineStatus } from '@/hooks/useOnlineStatus'
import { authConnectionMessage } from '@/lib/authConnection'
import { useAuthSource } from '@/hooks/useAuthSource'
import { useServerUrl } from '@/hooks/useServerUrl'
import { useSSE } from '@/hooks/useSSE'
import { useDelayedFlag } from '@/hooks/useDelayedFlag'
import { useSessions } from '@/hooks/queries/useSessions'
import { useReconnectingState } from '@/hooks/useReconnectingState'
import { useSyncingState } from '@/hooks/useSyncingState'
import { pushNotificationsDisabled, usePushNotifications } from '@/hooks/usePushNotifications'
import { usePageZoomGuard } from '@/hooks/usePageZoomGuard'
import { useViewportHeight } from '@/hooks/useViewportHeight'
import { useVisibilityReporter } from '@/hooks/useVisibilityReporter'
import { getAppSseResyncQueryKeys, resyncAppQuery } from '@/lib/sseResync'
import { refreshAllAgyCatalogs } from '@/lib/agyCatalogAnnouncement'
import { AppContextProvider } from '@/lib/app-context'
import { clearMessageWindow, recoverWindowAfterGapResume, rewindMessageWindow, syncTailMessages } from '@/lib/message-window-store'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useTranslation } from '@/lib/use-translation'
import { translateInputRequestTitle } from '@/lib/input-request-toast'
import { VoiceProvider } from '@/lib/voice-context'
import { requireHubUrlForLogin } from '@/lib/runtime-config'
import { getAppGlobalSseSubscription, getAppSessionSseSubscription } from '@/lib/appSseSubscriptions'
import { canUseAppBadging, useAppBadge } from '@/hooks/useAppBadge'
import { useAppBadgePreference } from '@/hooks/useAppBadgePreference'
import { reconcileQueuedStateAfterConnect } from '@/lib/queued-state-reconciliation'
import { AUTH_PROXY_REDIRECT_MESSAGE, fetchThroughAuthProxy, openAuthProxySignIn } from '@/api/authProxy'
import { LoginPrompt } from '@/components/LoginPrompt'
import { InstallPrompt } from '@/components/InstallPrompt'
import { OfflineBanner } from '@/components/OfflineBanner'
import { PwaUpdateBanner, PwaUpdateBannerWithStatusOffset } from '@/components/PwaUpdateBanner'
import { SyncingBanner } from '@/components/SyncingBanner'
import { ReconnectingBanner } from '@/components/ReconnectingBanner'
import { VoiceErrorBanner } from '@/components/VoiceErrorBanner'
import { RunnerVersionSkewBanner } from '@/components/RunnerVersionSkewBanner'
import { LoadingState } from '@/components/LoadingState'
import { CodexQuestionSubmissionProvider } from '@/components/ToolCard/CodexQuestionSubmission'
import { ToastContainer } from '@/components/ToastContainer'
import { PwaUpdateProvider, usePwaUpdateContext } from '@/lib/pwa-update-context'
import { useRequestsRedirected } from '@/hooks/useRequestsRedirected'
import { getSafeLocalStorage, fetchPublicHubHealth, recordHubWebBuildId, shouldCheckSwUpdateForHubHealth, type HubHealthProbe } from '@/lib/swStaticCache'
import { ToastProvider, useAddToast } from '@/lib/toast-context'
import { getNotificationClickHref, NOTIFICATION_CLICK_ACK_TYPE } from '@/lib/notificationClick'
import type { SyncEvent } from '@/types/api'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

const REQUIRE_SERVER_URL = requireHubUrlForLogin()
/** Matches the native apps: transient connection states show after 2s. */
const CONNECTION_STATUS_DELAY_MS = 2_000

function withPwaBanner(content: ReactNode) {
    return (
        <>
            <PwaUpdateBanner />
            {content}
        </>
    )
}

export function App() {
    return (
        <ToastProvider>
            <PwaUpdateProvider>
                <AppInner />
            </PwaUpdateProvider>
        </ToastProvider>
    )
}

function AppInner() {
    const { t } = useTranslation()
    const { serverUrl, baseUrl, setServerUrl, clearServerUrl } = useServerUrl()
    const { authSource, isLoading: isAuthSourceLoading, setAccessToken, setPasskeySession, clearAuth } = useAuthSource(baseUrl)
    const { token, api, isLoading: isAuthLoading, error: authError, needsBinding, connectionError, retryConnection, cancelRecovery, bind, handleSseClosed } = useAuth(authSource, baseUrl)
    const isOnline = useOnlineStatus()
    const isRedirected = useRequestsRedirected(api)
    const connectionMessage = connectionError ? authConnectionMessage(connectionError, isOnline) : null
    const [titleSuggestionAvailable, setTitleSuggestionAvailable] = useState(false)
    const goBack = useAppGoBack()
    const pathname = useLocation({ select: (location) => location.pathname })
    const matchRoute = useMatchRoute()
    const router = useRouter()
    const addToast = useAddToast()
    const { checkForUpdates, pauseUpdateChecks } = usePwaUpdateContext()
    // The service worker's script comes through the same gateway.
    useEffect(() => isRedirected ? pauseUpdateChecks() : undefined, [isRedirected, pauseUpdateChecks])
    const healthRequestSeqRef = useRef(0)

    const refreshHubHealth = useCallback((options?: { resetOnError?: boolean }) => {
        const requestSeq = ++healthRequestSeqRef.current
        if (!api || options?.resetOnError) {
            setTitleSuggestionAvailable(false)
        }

        const handleHealthResponse = (health: HubHealthProbe | null) => {
            if (!health || healthRequestSeqRef.current !== requestSeq) {
                return
            }
            if (api) {
                setTitleSuggestionAvailable(health.capabilities?.titleSuggestion === true)
            }
            const appVersion = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '0.0.0'
            const storage = getSafeLocalStorage()
            if (shouldCheckSwUpdateForHubHealth({
                baseUrl,
                windowOrigin: window.location.origin,
                appVersion,
                health,
                storage,
            })) {
                void checkForUpdates().then((succeeded) => {
                    if (succeeded) {
                        recordHubWebBuildId(storage, health.webBuildId)
                    }
                })
            }
        }

        const healthPromise: Promise<HubHealthProbe | null> = api
            ? api.getHealth()
            : fetchPublicHubHealth({
                baseUrl,
                windowOrigin: window.location.origin,
                fetchImpl: fetchThroughAuthProxy,
            })

        void healthPromise
            .then(handleHealthResponse)
            .catch(() => {
                if (options?.resetOnError && healthRequestSeqRef.current === requestSeq) {
                    setTitleSuggestionAvailable(false)
                }
            })
    }, [api, baseUrl, checkForUpdates])

    useEffect(() => {
        refreshHubHealth({ resetOnError: true })
        return () => {
            healthRequestSeqRef.current += 1
        }
    }, [refreshHubHealth])

    useEffect(() => {
        const tg = getTelegramWebApp()
        tg?.ready()
        tg?.expand()
        initializeTheme()
        initializeThemeColors()
        initializeChatSurfaceColors()
    }, [])

    useEffect(() => {
        if (!('serviceWorker' in navigator)) {
            return
        }

        const handleServiceWorkerMessage = (event: MessageEvent<unknown>) => {
            const href = getNotificationClickHref(event.data, window.location.origin)
            if (!href) return
            const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`
            if (currentHref !== href) {
                router.history.push(href)
            }
            event.ports[0]?.postMessage({ type: NOTIFICATION_CLICK_ACK_TYPE })
        }

        navigator.serviceWorker.addEventListener('message', handleServiceWorkerMessage)
        return () => {
            navigator.serviceWorker.removeEventListener('message', handleServiceWorkerMessage)
        }
    }, [router])

    // Track visual viewport height for mobile keyboard avoidance (see useViewportHeight.ts)
    useViewportHeight()

    usePageZoomGuard()

    useEffect(() => {
        const tg = getTelegramWebApp()
        const backButton = tg?.BackButton
        if (!backButton) return

        if (pathname === '/' || pathname === '/sessions') {
            backButton.offClick(goBack)
            backButton.hide()
            return
        }

        backButton.show()
        backButton.onClick(goBack)
        return () => {
            backButton.offClick(goBack)
            backButton.hide()
        }
    }, [goBack, pathname])
    const queryClient = useQueryClient()
    // The files routes can render beside a still-mounted chat (wide viewports),
    // so keep the session's message stream selected there too.
    const sessionMatch = matchRoute({ to: '/sessions/$sessionId' })
        || matchRoute({ to: '/sessions/$sessionId/files' })
        || matchRoute({ to: '/sessions/$sessionId/file' })
    const selectedSessionId = sessionMatch && sessionMatch.sessionId !== 'new' ? sessionMatch.sessionId : null
    const { isSyncing, startSync, endSync } = useSyncingState()
    const {
        isReconnecting: sseDisconnected,
        reason: sseDisconnectReason,
        reportConnect: reportSseConnect,
        reportDisconnect: reportSseDisconnect
    } = useReconnectingState()
    const syncTokenRef = useRef(0)
    const isFirstConnectRef = useRef(true)
    const baseUrlRef = useRef(baseUrl)
    const pushPromptedRef = useRef(false)
    const { appBadgeEnabled: appBadgePreferenceEnabled } = useAppBadgePreference()
    const appBadgeEnabled = Boolean(api && token && appBadgePreferenceEnabled && canUseAppBadging())
    const {
        sessions: appBadgeSessions,
        isLoading: appBadgeSessionsLoading,
        error: appBadgeSessionsError,
    } = useSessions(api, { enabled: appBadgeEnabled })
    useAppBadge({
        enabled: appBadgeEnabled,
        scope: baseUrl,
        sessions: appBadgeSessions,
        isLoading: appBadgeSessionsLoading,
        hasError: Boolean(appBadgeSessionsError),
    })
    const { isSupported: isPushSupported, permission: pushPermission, subscribe } = usePushNotifications(api)

    useEffect(() => {
        if (baseUrlRef.current === baseUrl) {
            return
        }
        baseUrlRef.current = baseUrl
        isFirstConnectRef.current = true
        syncTokenRef.current = 0
        queryClient.clear()
    }, [baseUrl, queryClient])

    const clearSignInUrl = useCallback((dropLaunchData = false) => {
        const cleanParams = (value: string, prefix: '?' | '#') => {
            const params = new URLSearchParams(value.slice(1))
            let changed = false
            for (const key of [...params.keys()]) {
                if (['token', 'server', 'hub'].includes(key) || dropLaunchData && (key === 'initData' || key === 'startapp' || key.startsWith('tgWebApp'))) {
                    params.delete(key); changed = true
                }
            }
            const cleaned = params.toString()
            return changed ? cleaned ? prefix + cleaned : '' : value
        }
        const { pathname, search, hash, state } = router.history.location
        const browserUrl = new URL(window.location.href)
        const nextHref = pathname + cleanParams(search, '?') + cleanParams(hash, '#')
        const browserHref = browserUrl.pathname + cleanParams(browserUrl.search, '?') + cleanParams(browserUrl.hash, '#')
        if (nextHref !== pathname + search + hash) router.history.replace(nextHref, state)
        // Telegram bootstrap may use memory history; auth reads the real URL.
        if (browserHref !== browserUrl.pathname + browserUrl.search + browserUrl.hash) window.history.replaceState(window.history.state, '', browserHref)
    }, [router])
    // Clean up direct access links after success or an explicit abandoned recovery.
    useEffect(() => { if (token && api) clearSignInUrl() }, [token, api, clearSignInUrl])
    const abandonRecovery = useCallback(() => {
        if (authSource?.type === 'telegram' || isTelegramApp()) return
        cancelRecovery()
        clearAuth()
        clearSignInUrl(true)
    }, [authSource, cancelRecovery, clearSignInUrl, clearAuth])

    useEffect(() => {
        if (!api || !token) {
            pushPromptedRef.current = false
            return
        }
        if (isTelegramApp() || !isPushSupported) {
            return
        }
        if (pushPromptedRef.current) {
            return
        }
        pushPromptedRef.current = true

        const run = async () => {
            if (pushPermission === 'granted' && !pushNotificationsDisabled()) {
                await subscribe()
            }
        }

        void run()
    }, [api, isPushSupported, pushPermission, subscribe, token])

    const handleSseConnect = useCallback((info: { resumed: boolean }) => {
        // Clear disconnected state on successful connection
        reportSseConnect()

        const isFirstConnect = isFirstConnectRef.current
        const invalidationKeys = getAppSseResyncQueryKeys(info, isFirstConnect)
        if (!isFirstConnect) {
            refreshHubHealth()
        }

        // The hub replayed every event missed during the gap, so the caches
        // are already consistent - the full refetch below would only re-download
        // what the replay just delivered. First connects and long gaps arrive
        // with resumed=false and take the resync path.
        if (invalidationKeys.length === 0) {
            return invalidationKeys
        }

        // Increment token to track this specific connection
        const token = ++syncTokenRef.current

        // Only force show banner on first connect (page load)
        // Subsequent connects (session switches) use non-forced mode
        // which only shows banner when returning from background
        if (isFirstConnect) {
            isFirstConnectRef.current = false
            startSync({ force: true })
        } else {
            startSync()
        }
        const invalidations = [
            ...invalidationKeys.map((queryKey) => resyncAppQuery(queryClient, queryKey)),
            refreshAllAgyCatalogs(queryClient)
        ]
        const refreshMessages = (selectedSessionId && api)
            ? recoverWindowAfterGapResume(api, selectedSessionId)
            : Promise.resolve()
        Promise.all([...invalidations, refreshMessages])
            .catch((error) => {
                console.error('Failed to invalidate queries on SSE connect:', error)
            })
            .finally(() => {
                // Only end sync if this is still the latest connection
                if (syncTokenRef.current === token) {
                    endSync()
                }
            })
        return invalidationKeys
    }, [api, queryClient, refreshHubHealth, selectedSessionId, startSync, endSync, reportSseConnect])

    // A stream doesn't say whether it failed because of a redirect.
    const checkForRedirect = useCallback(() => { void api?.redirectGate?.check() }, [api])

    const handleSseDisconnect = useCallback((reason: string) => {
        // Only show reconnecting banner if we've already connected once
        if (!isFirstConnectRef.current) {
            reportSseDisconnect(reason)
        }
        if (reason === 'closed') {
            handleSseClosed()
        } else {
            checkForRedirect()
        }
    }, [checkForRedirect, handleSseClosed, reportSseDisconnect])

    const handleSseEvent = useCallback((event: SyncEvent) => {
        if (event.type !== 'messages-invalidated') {
            return
        }
        if (!api || event.sessionId !== selectedSessionId) {
            return
        }
        if (event.reason === 'rewind' && event.truncateFromLocalId) {
            rewindMessageWindow(event.sessionId, event.truncateFromLocalId)
        } else {
            clearMessageWindow(event.sessionId)
        }
        void syncTailMessages(api, event.sessionId)
    }, [api, selectedSessionId])

    const handleSessionSseConnect = useCallback((info: { resumed: boolean }) => {
        if (!api || !selectedSessionId) {
            return
        }
        // A resumed connection replayed messages-consumed/message events for
        // this session, so the queued-state snapshot cannot have drifted.
        if (info.resumed) {
            return
        }
        // First connects and gaps cannot prove continuity: reconcile the window
        // from an authoritative latest page (applied by id, keeping loaded
        // history) so in-place row updates (merged tool-call ticks) the replay
        // cannot deliver are recovered too.
        recoverWindowAfterGapResume(api, selectedSessionId).catch((error) => {
            console.error('Failed to recover the message window after an SSE gap:', error)
        })
        void reconcileQueuedStateAfterConnect(api, selectedSessionId).catch((error) => {
            console.error('Failed to reconcile queued state after SSE connect:', error)
        })
    }, [api, selectedSessionId])

    // A chat opened while requests were redirected has no messages yet, and a stream that resumes
    // without a gap doesn't load them.
    useEffect(() => {
        if (!isRedirected || !api || !selectedSessionId) return
        return () => {
            if (api.redirectGate?.isRedirected()) return
            recoverWindowAfterGapResume(api, selectedSessionId).catch((error) => {
                console.error('Failed to recover the message window after redirected requests:', error)
            })
        }
    }, [api, isRedirected, selectedSessionId])

    const translateIncomingToast = useCallback((title: string, body: string): { title: string; body: string } => {
        const normalizedTitle = title.trim()
        const normalizedBody = body.trim()
        const inputTitle = translateInputRequestTitle(normalizedTitle, t)
        if (inputTitle) {
            return { title: inputTitle, body: normalizedBody }
        }

        if (normalizedTitle === 'Ready for input') {
            const waitingMatch = normalizedBody.match(/^(.+)\s+is waiting in\s+(.+)$/i)
            if (waitingMatch) {
                const agent = waitingMatch[1]?.trim() ?? ''
                const sessionName = waitingMatch[2]?.trim() ?? ''
                return {
                    title: t('toast.ready.title'),
                    body: t('toast.ready.body', { agent, session: sessionName })
                }
            }
            return {
                title: t('toast.ready.title'),
                body: normalizedBody
            }
        }

        if (normalizedTitle === 'Permission Request') {
            return {
                title: t('toast.permission.title'),
                body: normalizedBody
            }
        }

        if (normalizedTitle === 'Task completed') {
            return {
                title: t('toast.task.completed'),
                body: normalizedBody
            }
        }

        if (normalizedTitle === 'Task failed') {
            return {
                title: t('toast.task.failed'),
                body: normalizedBody
            }
        }

        return { title, body }
    }, [t])

    const handleToast = useCallback((event: ToastEvent) => {
        const localized = translateIncomingToast(event.data.title, event.data.body)
        addToast({
            title: localized.title,
            body: localized.body,
            sessionId: event.data.sessionId,
            url: event.data.url
        })
    }, [addToast, translateIncomingToast])

    const globalEventSubscription = useMemo(() => getAppGlobalSseSubscription(), [])
    const sessionEventSubscription = useMemo(
        () => getAppSessionSseSubscription(selectedSessionId),
        [selectedSessionId]
    )
    const sseEnabled = Boolean(api && token)

    const { subscriptionId: globalSubscriptionId } = useSSE({
        enabled: sseEnabled,
        token: token ?? '',
        baseUrl,
        subscription: globalEventSubscription,
        scope: 'global',
        paused: isRedirected,
        hubClock: api?.hubClock,
        onConnect: handleSseConnect,
        onDisconnect: handleSseDisconnect,
        onEvent: () => {},
        onToast: handleToast
    })

    const { subscriptionId: sessionSubscriptionId } = useSSE({
        enabled: sseEnabled && Boolean(sessionEventSubscription),
        token: token ?? '',
        baseUrl,
        subscription: sessionEventSubscription ?? undefined,
        scope: 'full',
        paused: isRedirected,
        onConnect: handleSessionSseConnect,
        onDisconnect: checkForRedirect,
        onEvent: handleSseEvent
    })

    const streamConnected = globalSubscriptionId !== null
    const showRedirectedBanner = isRedirected && isOnline
    const showReconnectingBanner = !showRedirectedBanner && !streamConnected && !isSyncing && (Boolean(connectionError) || sseDisconnected || !isOnline)
    const showAuthRefreshBanner = !showRedirectedBanner && streamConnected && !isSyncing && isOnline && Boolean(connectionError)
    // Transient states wait before showing; quick reconnects never flash.
    const revealRedirected = useDelayedFlag(showRedirectedBanner, CONNECTION_STATUS_DELAY_MS)
    const revealReconnecting = useDelayedFlag(showReconnectingBanner, CONNECTION_STATUS_DELAY_MS)
    const revealAuthRefresh = useDelayedFlag(showAuthRefreshBanner, CONNECTION_STATUS_DELAY_MS)
    const [connectionBannerHeight, setConnectionBannerHeight] = useState(0)
    const revealSyncing = useDelayedFlag(isSyncing, CONNECTION_STATUS_DELAY_MS)

    useVisibilityReporter({
        api,
        subscriptionId: globalSubscriptionId,
        enabled: sseEnabled
    })

    useVisibilityReporter({
        api,
        subscriptionId: sessionSubscriptionId,
        enabled: sseEnabled && Boolean(sessionEventSubscription)
    })

    // Loading auth source
    if (isAuthSourceLoading) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('loading')} className="text-sm" />
            </div>,
        )
    }

    // No auth source (browser environment, not logged in)
    if (!authSource) {
        return withPwaBanner(
            <LoginPrompt
                onLogin={setAccessToken}
                onPasskeyLogin={setPasskeySession}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
            />,
        )
    }

    if (needsBinding) {
        return withPwaBanner(
            <LoginPrompt
                mode="bind"
                onBind={bind}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
                error={authError ?? undefined}
            />,
        )
    }

    if (connectionError && !token) {
        return withPwaBanner(
            <LoginPrompt
                mode="reconnect"
                onReconnect={retryConnection}
                onChooseHub={authSource.type === 'telegram' || isTelegramApp() ? undefined : abandonRecovery}
                error={connectionMessage}
                baseUrl={baseUrl}
                serverUrl={serverUrl}
                setServerUrl={setServerUrl}
                clearServerUrl={clearServerUrl}
                requireServerUrl={REQUIRE_SERVER_URL}
            />,
        )
    }

    // Authenticating (also covers the gap before useAuth effect starts)
    if (isAuthLoading || (authSource && !token && !authError)) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('authorizing')} className="text-sm" />
            </div>,
        )
    }

    // Auth error
    if (authError || !token || !api) {
        // If using an access token or passkey and auth failed, show login again
        if (authSource.type === 'accessToken' || authSource.type === 'passkey' || authSource.type === 'cloudflareAccess') {
            return withPwaBanner(
                <LoginPrompt
                    onLogin={setAccessToken}
                    onPasskeyLogin={setPasskeySession}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                    error={authSource.type === 'cloudflareAccess' && authError !== AUTH_PROXY_REDIRECT_MESSAGE ? undefined : authError ?? t('login.error.authFailed')}
                />,
            )
        }

        // Telegram auth failed
        return withPwaBanner(
            <div className="p-4 space-y-3">
                <div className="text-base font-semibold">{t('login.title')}</div>
                <div className="text-sm text-red-600">
                    {authError ?? t('login.error.authFailed')}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    Open this page from Telegram using the bot's "Open App" button (not "Open in browser").
                </div>
            </div>,
        )
    }

    const { origin: hubOrigin, host: hubHost } = new URL(baseUrl || window.location.origin, window.location.href)

    return (
        <AppContextProvider value={{ api, token, baseUrl, titleSuggestionAvailable }}>
            <VoiceProvider>
                <SyncingBanner isSyncing={revealSyncing && !revealRedirected} />
                <ReconnectingBanner
                    isReconnecting={revealRedirected}
                    message={t('redirected.message', { host: hubHost })}
                    action={(
                        <button type="button" className="underline" onClick={() => openAuthProxySignIn(hubOrigin)}>
                            {t('login.redirect.open', { host: hubHost })}
                        </button>
                    )}
                    onHeightChange={setConnectionBannerHeight}
                />
                <ReconnectingBanner
                    isReconnecting={revealReconnecting && !streamConnected}
                    reason={!isOnline ? authConnectionMessage({}, false) : connectionMessage ?? sseDisconnectReason}
                    onHeightChange={setConnectionBannerHeight}
                />
                <ReconnectingBanner
                    isReconnecting={revealAuthRefresh && streamConnected}
                    message="Sign-in refresh failed. Chat updates may be delayed; retrying automatically."
                    onHeightChange={setConnectionBannerHeight}
                    reason={connectionError?.diagnostic ?? (connectionError?.status ? `HTTP ${connectionError.status}` : null)}
                />
                <VoiceErrorBanner />
                <OfflineBanner
                    isHubConnected={globalSubscriptionId !== null}
                    isReconnecting={showReconnectingBanner}
                />
                <div className="h-full min-h-0 flex flex-col" style={{
                    paddingTop: connectionBannerHeight,
                    '--route-safe-area-top': connectionBannerHeight ? '0px' : undefined
                } as CSSProperties}>
                    <PwaUpdateBannerWithStatusOffset
                        isSyncing={revealSyncing}
                        isReconnecting={revealReconnecting || revealAuthRefresh}
                        inStatusStack={connectionBannerHeight > 0}
                    />
                    <RunnerVersionSkewBanner inStatusStack={connectionBannerHeight > 0} />
                    <div className="flex min-h-0 flex-1 flex-col">
                        <CodexQuestionSubmissionProvider key={baseUrl}>
                            <Outlet />
                        </CodexQuestionSubmissionProvider>
                    </div>
                </div>
                <ToastContainer />
                <InstallPrompt />
            </VoiceProvider>
        </AppContextProvider>
    )
}
