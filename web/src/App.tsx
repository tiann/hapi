import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Outlet, useLocation, useMatchRoute, useRouter } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { getTelegramWebApp, isTelegramApp } from '@/hooks/useTelegram'
import { initializeChatSurfaceColors } from '@/hooks/useChatSurfaceColors'
import { initializeTheme } from '@/hooks/useTheme'
import { initializeThemeColors } from '@/hooks/useThemeColors'
import { AUTH_FAILED_MESSAGE, useAuth, type SessionRetirement } from '@/hooks/useAuth'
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
import { useViewportHeight } from '@/hooks/useViewportHeight'
import { useVisibilityReporter } from '@/hooks/useVisibilityReporter'
import { getAppSseResyncQueryKeys } from '@/lib/sseResync'
import { refreshAllAgyCatalogs } from '@/lib/agyCatalogAnnouncement'
import { AppContextProvider } from '@/lib/app-context'
import { clearMessageWindow, recoverWindowAfterGapResume, rewindMessageWindow, syncTailMessages } from '@/lib/message-window-store'
import { clearAuthenticatedApiCaches } from '@/lib/swCachePolicy'
import { decodeJwtIdentityKey } from '@/lib/authIdentity'
import {
    clearTransientIdentityStores,
    credentialIdentityStorageKey,
    identityChangeNeedsReload,
    readCredentialIdentity,
    readCredentialRecord,
    readLastIdentityKey,
    readLastIdentityRevision,
    reconcileIdentityOnBoot,
    reloadForIdentityChange,
    sharedCredentialOf,
    writeCredentialIdentity,
    writeLastIdentityKey,
    writeTabIdentityKey,
    type SharedCredential,
} from '@/lib/identity-switch'
import { composerDraftIdentityScope, setComposerDraftScope } from '@/lib/composerDraftScope'
import { postPushAudience, pushAudienceFromToken, type PushAudience } from '@/lib/pushAudience'
import { useAppGoBack } from '@/hooks/useAppGoBack'
import { useTranslation } from '@/lib/use-translation'
import { translateInputRequestTitle } from '@/lib/input-request-toast'
import { VoiceProvider } from '@/lib/voice-context'
import { AUTH_PROXY_REDIRECT_MESSAGE } from '@/api/authProxy'
import { requireHubUrlForLogin } from '@/lib/runtime-config'
import { getAppGlobalSseSubscription, getAppSessionSseSubscription } from '@/lib/appSseSubscriptions'
import { canUseAppBadging, useAppBadge } from '@/hooks/useAppBadge'
import { useAppBadgePreference } from '@/hooks/useAppBadgePreference'
import { reconcileQueuedStateAfterConnect } from '@/lib/queued-state-reconciliation'
import { LoginPrompt } from '@/components/LoginPrompt'
import { InstallPrompt } from '@/components/InstallPrompt'
import { OfflineBanner } from '@/components/OfflineBanner'
import { PwaUpdateBanner, PwaUpdateBannerWithStatusOffset } from '@/components/PwaUpdateBanner'
import { SyncingBanner } from '@/components/SyncingBanner'
import { ReconnectingBanner } from '@/components/ReconnectingBanner'
import { VoiceErrorBanner } from '@/components/VoiceErrorBanner'
import { RunnerVersionSkewBanner } from '@/components/RunnerVersionSkewBanner'
import { LoadingState } from '@/components/LoadingState'
import { ToastContainer } from '@/components/ToastContainer'
import { PwaUpdateProvider } from '@/lib/pwa-update-context'
import { ToastProvider, useAddToast } from '@/lib/toast-context'
import { getNotificationClickHref, NOTIFICATION_CLICK_ACK_TYPE, NOTIFICATION_CLICK_DECLINED_TYPE, notificationClickMatchesAccount } from '@/lib/notificationClick'
import type { SyncEvent } from '@/types/api'

type ToastEvent = Extract<SyncEvent, { type: 'toast' }>

const REQUIRE_SERVER_URL = requireHubUrlForLogin()
/** Matches the native apps: transient connection states show after 2s. */
const CONNECTION_STATUS_DELAY_MS = 2_000
// A failed push enrollment retries with growing delays, then gives up until
// the next identity change restarts the cycle.
const PUSH_ENROLL_MAX_ATTEMPTS = 5
const PUSH_ENROLL_RETRY_BASE_MS = 2_000
const PUSH_ENROLL_RETRY_MAX_MS = 30_000

// A retirement that this tab originated is the hub's latest answer for the
// credential the tab signed in with. Recording it retires every sibling tab
// holding a session from that credential, whichever tab owns the shared
// marker. The marker and the push audience are cleared only when the retired
// identity owns them; the return value tells the caller that it did.
function publishRetirement(
    baseUrl: string,
    event: SessionRetirement,
    credential: SharedCredential | null,
    validated: string | null,
    sourceType: string | undefined,
): boolean {
    // A tab that follows a sibling, or never committed its session, proves nothing new.
    if (event.reason === 'sibling' || event.reason === 'disputed') return false
    const snapshot = 'snapshot' in event ? event.snapshot : null
    if (snapshot && snapshot.baseUrl !== baseUrl) return false

    // Only the hub's own answer is recorded for the sibling tabs: local expiry,
    // a generic proxy page or a gateway 400 retire this tab alone, and a raw
    // token that never validated (a bad link, a mistyped token) says nothing
    // about the sign-in other tabs hold.
    const recordsAnswer = event.reason !== 'rejected'
        || (event.hubAnswer && (validated !== null || sourceType !== 'accessToken'))
    // A tab-local outcome changes no shared state: the marker and the push
    // audience belong to every tab holding the same account.
    if (!recordsAnswer) return false

    const retired = new Set<string>()
    if (validated) retired.add(validated)
    // A sign-out also empties this browser's stored sign-in.
    const credentials = new Set([credential, event.reason === 'logout' ? 'stored' as const : null])
    for (const shared of credentials) {
        if (!shared) continue
        // An answer recorded after this exchange started is newer than its outcome.
        if (snapshot && shared === credential && snapshot.credentialRecord !== readCredentialRecord(baseUrl, shared)) return false
        const recorded = readCredentialIdentity(baseUrl, shared)
        if (recorded) retired.add(recorded)
        const next = event.reason === 'switch' ? event.incoming : null
        writeCredentialIdentity(baseUrl, shared, next)
    }

    const owner = readLastIdentityKey(baseUrl)
    if (typeof owner !== 'string' || !retired.has(owner)) return false
    if (snapshot && (snapshot.identity !== owner || snapshot.revision !== readLastIdentityRevision(baseUrl))) return false
    writeLastIdentityKey(baseUrl, null)
    return true
}

function withPwaBanner(content: ReactNode) {
    return (
        <>
            <PwaUpdateBanner />
            {content}
        </>
    )
}

export function App() {
    // The toast provider sits above the identity-keyed subtree, so it needs an
    // explicit signal when the authenticated app is replaced.
    const [toastEpoch, setToastEpoch] = useState(0)
    const bumpToastEpoch = useCallback(() => setToastEpoch((epoch) => epoch + 1), [])
    return (
        <ToastProvider identityKey={String(toastEpoch)}>
            <PwaUpdateProvider>
                <AppInner onToastIdentityChange={bumpToastEpoch} />
            </PwaUpdateProvider>
        </ToastProvider>
    )
}

function AppInner({ onToastIdentityChange }: { onToastIdentityChange: () => void }) {
    const { t } = useTranslation()
    const { serverUrl, baseUrl, setServerUrl, clearServerUrl } = useServerUrl()
    const queryClient = useQueryClient()
    const syncTokenRef = useRef(0)
    const isFirstConnectRef = useRef(true)
    const pushPromptedRef = useRef(false)
    // The enrollment budget belongs to the identity, not to one effect run: a
    // same-identity token refresh re-runs the effect, and the resumed cycle
    // keeps the attempts and the delay it has left instead of starting over.
    const pushEnrollAttemptsRef = useRef(0)
    const pushEnrollDelayRef = useRef(PUSH_ENROLL_RETRY_BASE_MS)
    const pushEnrollGenerationRef = useRef(0)
    const hadTokenRef = useRef(false)
    const bootReconciledRef = useRef(false)
    const identityChangeDetectedRef = useRef(false)
    const lastValidatedIdentityRef = useRef<string | null>(null)
    const revalidatedExchangeRef = useRef<object | null>(null)
    // Boot reconciliation runs exactly once per document, only against the
    // identity the hub proves: the settled effect below reconciles before any
    // identity-scoped consumer mounts, so the authenticated tree stays gated
    // until that run.
    const [bootReady, setBootReady] = useState(false)
    const [identityChangeReloading, setIdentityChangeReloading] = useState(false)
    const [revalidationTick, setRevalidationTick] = useState(0)
    // The audience the service worker was last told about, as a dedupe key.
    // Starts as undefined (not null) so the initial state is always posted
    // once: a page loaded while signed out must clear an audience the worker
    // still holds in IndexedDB from a previous session.
    const lastPostedPushAudienceRef = useRef<string | null | undefined>(undefined)
    const resetPushEnrollment = useCallback(() => {
        pushPromptedRef.current = false
        pushEnrollAttemptsRef.current = 0
        pushEnrollDelayRef.current = PUSH_ENROLL_RETRY_BASE_MS
        // Retire any cycle still in flight so it cannot spend the new
        // identity's budget or overwrite its backoff delay before the effect
        // cleanup runs.
        pushEnrollGenerationRef.current += 1
    }, [])
    const clearUserCaches = useCallback(() => {
        isFirstConnectRef.current = true
        syncTokenRef.current = 0
        // In-flight UI recovery is dropped with the identity that started it;
        // the user starts fresh after switching accounts.
        clearTransientIdentityStores(queryClient)
    }, [queryClient])
    // Transient stores are cleared by the boot that follows an identity
    // switch, not by the switch itself: the outgoing document must not keep
    // writing behind a reload.
    const clearAudienceForBoot = useCallback(() => {
        const revision = readLastIdentityRevision(baseUrl)
        lastPostedPushAudienceRef.current = null
        postPushAudience(null, {
            revision,
            shouldPost: () => revision === undefined || readLastIdentityRevision(baseUrl) === revision,
        })
    }, [baseUrl])
    const postCheckedPushAudience = useCallback((audience: PushAudience | null, expectedIdentity: string | null) => {
        const revision = readLastIdentityRevision(baseUrl)
        const shouldPost = () => {
            const shared = readLastIdentityKey(baseUrl)
            if (shared !== undefined && shared !== expectedIdentity) return false
            if (revision !== undefined && readLastIdentityRevision(baseUrl) !== revision) return false
            return true
        }
        if (!shouldPost()) return
        postPushAudience(audience, { revision, shouldPost })
    }, [baseUrl])
    const authSourceTypeRef = useRef<NonNullable<ReturnType<typeof useAuthSource>['authSource']>['type'] | undefined>(undefined)
    const handleRetirement = useCallback((event: SessionRetirement) => {
        resetPushEnrollment()
        setBootReady(false)
        const reload = event.reason === 'switch' || event.reason === 'sibling'
        if (reload) {
            identityChangeDetectedRef.current = true
            setIdentityChangeReloading(true)
        } else {
            writeTabIdentityKey(baseUrl, null)
        }

        const credential = sharedCredentialOf(authSourceTypeRef.current)
        if (publishRetirement(baseUrl, event, credential, lastValidatedIdentityRef.current, authSourceTypeRef.current)) clearAudienceForBoot()
        if (reload) reloadForIdentityChange()
    }, [baseUrl, clearAudienceForBoot, resetPushEnrollment])
    const { authSource, isLoading: isAuthSourceLoading, signedOut, discoveryFailed, discoveryRedirected, setAccessToken, setPasskeySession, clearAuth } = useAuthSource(baseUrl)
    authSourceTypeRef.current = authSource?.type
    const sharedCredential = sharedCredentialOf(authSource?.type)
    // The hub rejects passkey registration for Cloudflare Access sessions (HTTP 403).
    const passkeyRegistrationAllowed = authSource?.type !== 'cloudflareAccess'
    const { token, api, isLoading: isAuthLoading, error: authError, errorStatus: authErrorStatus, exchangeSnapshot, exchangeCredentialRecord, needsBinding, retry: retryAuth, connectionError, retryConnection, retireSession, bind, handleSseClosed } = useAuth(authSource, baseUrl, {
        onIdentityChange: (nextIdentity) => bootReconciledRef.current && (
            identityChangeNeedsReload(baseUrl, nextIdentity)
            || (lastValidatedIdentityRef.current !== null && lastValidatedIdentityRef.current !== nextIdentity)
        ),
        onRetire: handleRetirement,
    })
    useEffect(() => {
        if (token && bootReady) {
            hadTokenRef.current = true
            return
        }
        if (!token && hadTokenRef.current) {
            hadTokenRef.current = false
            if (!identityChangeDetectedRef.current) {
                void clearAuthenticatedApiCaches()
            }
        }
    }, [token, bootReady])

    // The only boot reconciliation, run once per document once the hub has
    // proven an identity (an exchanged HAPI token) or a proven sign-out
    // state: it decides from that proven identity alone. Stored credentials
    // are only a claim until the hub validates them, so they never name the
    // boot identity here. A detected switch skips this because that document
    // is being replaced by reload().
    useEffect(() => {
        if (identityChangeDetectedRef.current) return
        if (isAuthSourceLoading || isAuthLoading) return
        if (discoveryFailed) return
        // Explicit logout and terminal rejections already retired synchronously.
        // An exchange error alone never proves sign-out.
        if (!token && (signedOut || (authSource && !needsBinding))) return
        const currentIdentity = token ? decodeJwtIdentityKey(token) : null
        // Opening the gate records the validated identity for this tab and,
        // for a shared credential, as the hub's latest answer for it.
        const commitValidated = (identity: string) => {
            lastValidatedIdentityRef.current = identity
            // An answer another tab recorded after this exchange started is
            // newer than the exchange: this tab then follows it instead.
            if (sharedCredential && readCredentialRecord(baseUrl, sharedCredential) === exchangeCredentialRecord) {
                writeCredentialIdentity(baseUrl, sharedCredential, identity)
            }
            setBootReady(true)
        }
        // A record written after this exchange started is the hub's newer
        // answer for the credential. When it refuses this session or names
        // another account, this tab follows it before it reconciles caches,
        // takes the shared marker, posts an audience or opens the gate.
        if (token && !bootReady && sharedCredential && currentIdentity !== null
            && readCredentialRecord(baseUrl, sharedCredential) !== exchangeCredentialRecord) {
            const recorded = readCredentialIdentity(baseUrl, sharedCredential)
            if (recorded !== undefined && recorded !== currentIdentity) {
                retireSession({ reason: 'sibling' })
                return
            }
        }
        // Recheck the Access exchange snapshot right before committing the
        // boot identity: if another tab took ownership between useAuth's check
        // and this effect commit, revalidate instead of overwriting it.
        if (token && !bootReady && currentIdentity !== null && exchangeSnapshot && exchangeSnapshot.baseUrl === baseUrl) {
            const currentShared = readLastIdentityKey(baseUrl)
            const currentRev = readLastIdentityRevision(baseUrl)
            const sharedMoved = currentShared !== exchangeSnapshot.identity
                || currentRev !== exchangeSnapshot.revision
            if (sharedMoved && currentShared !== currentIdentity) {
                if (revalidatedExchangeRef.current !== exchangeSnapshot) {
                    revalidatedExchangeRef.current = exchangeSnapshot
                    void retryAuth({ internal: true }).finally(() => {
                        setRevalidationTick((tick) => tick + 1)
                    })
                    return
                }
                // Revalidation settled without replacing the disputed boot
                // session: retire it so the stale account never mounts and the
                // user gets the retryable sign-in prompt without touching the
                // newer shared marker or push audience.
                retireSession({ reason: 'disputed' })
                return
            }
        }
        if (!bootReconciledRef.current) {
            bootReconciledRef.current = true
            if (token && currentIdentity === null) {
                // A present token with no decodable identity is unknown, not a
                // signed-out boot: open the gate without reconciling or writing
                // markers so a later decodable token can reconcile normally.
                setBootReady(true)
                return
            }
            reconcileIdentityOnBoot(baseUrl, currentIdentity, queryClient, clearAudienceForBoot)
            // A signed-out boot keeps the gate closed so the first validated
            // sign-in records its identity before account-scoped views mount.
            if (currentIdentity !== null) commitValidated(currentIdentity)
            return
        }
        if (!token) return
        if (bootReady) {
            // A token whose identity was unknown on a previous boot pass opened
            // the gate without recording a validated identity; the first
            // decodable token still needs a normal reconciliation.
            if (currentIdentity === null || lastValidatedIdentityRef.current !== null) return
        }
        if (currentIdentity === null) {
            // A present token with no decodable identity is unknown, not a
            // proven sign-out: open the gate without reconciling or writing markers.
            setBootReady(true)
            return
        }
        const lastValidated = lastValidatedIdentityRef.current
        if (lastValidated !== null && currentIdentity === lastValidated) {
            const shared = readLastIdentityKey(baseUrl)
            if (shared !== currentIdentity) {
                if (shared !== null && shared !== undefined) {
                    void clearAuthenticatedApiCaches()
                }
                writeLastIdentityKey(baseUrl, currentIdentity)
            }
            writeTabIdentityKey(baseUrl, currentIdentity)
            commitValidated(currentIdentity)
            return
        }
        reconcileIdentityOnBoot(baseUrl, currentIdentity, queryClient, clearAudienceForBoot)
        commitValidated(currentIdentity)
    }, [baseUrl, sharedCredential, token, isAuthSourceLoading, isAuthLoading, discoveryFailed, needsBinding, signedOut, authSource, exchangeSnapshot, exchangeCredentialRecord, retryAuth, retireSession, revalidationTick, queryClient, clearAudienceForBoot, bootReady])

    // Draft helpers without a mounted composer (file/terminal composers,
    // dictation, send cleanup) use the same partition as the chat composer.
    // The effect runs after the outgoing composer's cleanup, so that final save
    // still lands under the identity that wrote it.
    const composerScope = composerDraftIdentityScope(baseUrl, token)
    useEffect(() => {
        if (identityChangeDetectedRef.current) return
        setComposerDraftScope(composerScope)
    }, [composerScope])

    // The worker's audience record is shared by all tabs. A second tab still
    // discovering Access, or whose discovery failed, must not say "signed out"
    // and delete it: that would strip the first tab's tagged notifications to
    // generic ones with no repost. Only proven sign-out states may clear.
    const audienceProvenSignedOut = needsBinding || signedOut
    const pushAudienceSettled = !identityChangeReloading && !isAuthSourceLoading && !isAuthLoading
        && !discoveryFailed
        && (token ? bootReady : audienceProvenSignedOut || !authSource)
    // Keep the service worker's stored audience in step with the app's active
    // identity: set on sign-in, replaced on an identity switch, cleared on
    // proven sign-out. Re-posting the same audience is cheap and repairs the
    // shared record when it was deleted externally.
    useEffect(() => {
        if (!pushAudienceSettled) return
        const currentIdentity = token ? decodeJwtIdentityKey(token) : null
        // A present token with no decodable identity is unknown, not a proven
        // sign-out: do not post or clear the audience until identity is known.
        if (token && currentIdentity === null) return
        const sharedIdentity = readLastIdentityKey(baseUrl)
        if (sharedIdentity !== undefined && sharedIdentity !== currentIdentity) return
        const audience = pushAudienceFromToken(token)
        const dedupeKey = audience ? `${audience.ns}\u0000${audience.sub}` : null
        if (lastPostedPushAudienceRef.current === dedupeKey) {
            if (audience) postCheckedPushAudience(audience, currentIdentity)
            return
        }
        lastPostedPushAudienceRef.current = dedupeKey
        postCheckedPushAudience(audience, currentIdentity)
    }, [token, pushAudienceSettled, baseUrl, postCheckedPushAudience])
    // A record deleted while this tab is idle is repaired as soon as the tab
    // is seen again, without waiting for the next token refresh.
    useEffect(() => {
        if (!pushAudienceSettled || !token) return
        const audience = pushAudienceFromToken(token)
        if (!audience) return
        const currentIdentity = decodeJwtIdentityKey(token)
        const repost = () => {
            postCheckedPushAudience(audience, currentIdentity)
        }
        const onVisibilityChange = () => {
            if (document.visibilityState === 'visible') repost()
        }
        window.addEventListener('focus', repost)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
            window.removeEventListener('focus', repost)
            document.removeEventListener('visibilitychange', onVisibilityChange)
        }
    }, [token, pushAudienceSettled, baseUrl, postCheckedPushAudience])
    // Follow the credential record: when the hub's latest answer for the
    // credential this tab signed in with is no longer this tab's identity
    // (another account, a rejection or a sign-out), hide the account and
    // reload to ask the hub again. A tab with its own credential (Telegram)
    // has no record and only retires on its own hub answer. The storage event
    // reports the change, with focus/visibility as a fallback.
    useEffect(() => {
        if (identityChangeReloading || !bootReady || !token || !sharedCredential) return
        const currentIdentity = decodeJwtIdentityKey(token)
        if (currentIdentity === null) return
        const storageKey = credentialIdentityStorageKey(baseUrl, sharedCredential)
        const checkCredentialRecord = () => {
            if (identityChangeDetectedRef.current) return
            const recorded = readCredentialIdentity(baseUrl, sharedCredential)
            if (recorded === undefined || recorded === currentIdentity) return
            retireSession({ reason: 'sibling' })
        }
        checkCredentialRecord()
        if (identityChangeDetectedRef.current) return
        const onStorage = (event: StorageEvent) => {
            if (event.storageArea && event.storageArea !== localStorage) return
            if (event.key !== null && event.key !== storageKey) return
            checkCredentialRecord()
        }
        const onVisibilityChange = () => {
            if (document.visibilityState === 'visible') checkCredentialRecord()
        }
        window.addEventListener('storage', onStorage)
        window.addEventListener('focus', checkCredentialRecord)
        document.addEventListener('visibilitychange', onVisibilityChange)
        return () => {
            window.removeEventListener('storage', onStorage)
            window.removeEventListener('focus', checkCredentialRecord)
            document.removeEventListener('visibilitychange', onVisibilityChange)
        }
    }, [baseUrl, bootReady, identityChangeReloading, retireSession, sharedCredential, token])
    const isOnline = useOnlineStatus()
    const connectionMessage = connectionError ? authConnectionMessage(connectionError, isOnline) : null
    const [titleSuggestionAvailable, setTitleSuggestionAvailable] = useState(false)
    const goBack = useAppGoBack()
    const pathname = useLocation({ select: (location) => location.pathname })
    const matchRoute = useMatchRoute()
    const router = useRouter()
    const addToast = useAddToast()

    const handleCloudflareReauth = useCallback(() => {
        const nextUrl = new URL(window.location.href)
        nextUrl.searchParams.set('cf_reauth', String(Date.now()))
        window.location.assign(nextUrl.toString())
    }, [])

    useEffect(() => {
        let cancelled = false
        setTitleSuggestionAvailable(false)
        if (!api) return () => { cancelled = true }

        void api.getHealth()
            .then((health) => {
                if (!cancelled) {
                    setTitleSuggestionAvailable(health.capabilities?.titleSuggestion === true)
                }
            })
            .catch(() => {
                if (!cancelled) setTitleSuggestionAvailable(false)
            })

        return () => {
            cancelled = true
        }
    }, [api])

    useEffect(() => {
        const tg = getTelegramWebApp()
        tg?.ready()
        tg?.expand()
        initializeTheme()
        initializeThemeColors()
        initializeChatSurfaceColors()
    }, [])

    // The account this tab may open notifications for: set only while the
    // hub-validated identity is on screen.
    const notificationAccountRef = useRef<PushAudience | null>(null)
    notificationAccountRef.current = bootReady && !identityChangeReloading ? pushAudienceFromToken(token) : null
    useEffect(() => {
        if (!('serviceWorker' in navigator)) {
            return
        }

        const handleServiceWorkerMessage = (event: MessageEvent<unknown>) => {
            const href = getNotificationClickHref(event.data, window.location.origin)
            if (!href) return
            if (!notificationClickMatchesAccount(event.data, notificationAccountRef.current)) {
                event.ports[0]?.postMessage({ type: NOTIFICATION_CLICK_DECLINED_TYPE })
                return
            }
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

    useEffect(() => {
        const preventDefault = (event: Event) => {
            event.preventDefault()
        }

        const onWheel = (event: WheelEvent) => {
            if (event.ctrlKey) {
                event.preventDefault()
            }
        }

        const onKeyDown = (event: KeyboardEvent) => {
            const modifier = event.ctrlKey || event.metaKey
            if (!modifier) return
            if (event.key === '+' || event.key === '-' || event.key === '=' || event.key === '0') {
                event.preventDefault()
            }
        }

        document.addEventListener('gesturestart', preventDefault as EventListener, { passive: false })
        document.addEventListener('gesturechange', preventDefault as EventListener, { passive: false })
        document.addEventListener('gestureend', preventDefault as EventListener, { passive: false })

        window.addEventListener('wheel', onWheel, { passive: false })
        window.addEventListener('keydown', onKeyDown)

        return () => {
            document.removeEventListener('gesturestart', preventDefault as EventListener)
            document.removeEventListener('gesturechange', preventDefault as EventListener)
            document.removeEventListener('gestureend', preventDefault as EventListener)

            window.removeEventListener('wheel', onWheel)
            window.removeEventListener('keydown', onKeyDown)
        }
    }, [])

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
    const baseUrlRef = useRef(baseUrl)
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
    const { isSupported: isPushSupported, permission: pushPermission, subscribe, lastSubscribeFailedTerminally } = usePushNotifications(api)

    useEffect(() => {
        if (baseUrlRef.current === baseUrl) {
            return
        }
        baseUrlRef.current = baseUrl
        lastValidatedIdentityRef.current = null
        bootReconciledRef.current = false
        setBootReady(false)
        clearUserCaches()
        onToastIdentityChange()
    }, [baseUrl, clearUserCaches, onToastIdentityChange])

    const clearSignInUrl = useCallback((dropLaunchData = false) => {
        const cleanParams = (value: string, prefix: '?' | '#') => {
            const params = new URLSearchParams(value.slice(1))
            let changed = false
            for (const key of [...params.keys()]) {
                // cf_reauth is the Cloudflare Access re-login nonce added by the
                // sign-in flow; strip it alongside the other direct-link params.
                if (['token', 'server', 'hub', 'cf_reauth'].includes(key) || dropLaunchData && (key === 'initData' || key === 'startapp' || key.startsWith('tgWebApp'))) {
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
        retireSession({ reason: 'logout' })
        clearAuth()
        clearSignInUrl(true)
    }, [authSource, retireSession, clearSignInUrl, clearAuth])

    useEffect(() => {
        if (!api || !token) {
            resetPushEnrollment()
            return
        }
        if (isTelegramApp() || !isPushSupported) {
            return
        }
        if (pushPromptedRef.current) {
            return
        }
        pushPromptedRef.current = true

        const generation = pushEnrollGenerationRef.current + 1
        pushEnrollGenerationRef.current = generation
        let finished = false
        let retryTimer: ReturnType<typeof setTimeout> | null = null
        const run = async () => {
            while (pushEnrollAttemptsRef.current < PUSH_ENROLL_MAX_ATTEMPTS) {
                if (generation !== pushEnrollGenerationRef.current) return
                // Stop when the browser no longer grants notification
                // permission or the user disabled push: retrying would only
                // fail again.
                if (Notification.permission !== 'granted' || pushNotificationsDisabled()) {
                    finished = true
                    return
                }
                pushEnrollAttemptsRef.current += 1
                const subscribed = await subscribe()
                // An interrupted cycle's in-flight subscribe can resolve after
                // the next cycle starts; only the current generation may spend
                // the resumed budget or retire the cycle.
                if (generation !== pushEnrollGenerationRef.current) return
                if (subscribed) {
                    finished = true
                    return
                }
                if (lastSubscribeFailedTerminally() || pushEnrollAttemptsRef.current >= PUSH_ENROLL_MAX_ATTEMPTS) {
                    finished = true
                    return
                }
                const delay = pushEnrollDelayRef.current
                await new Promise<void>((resolve) => {
                    retryTimer = setTimeout(() => { retryTimer = null; resolve() }, delay)
                })
                pushEnrollDelayRef.current = Math.min(PUSH_ENROLL_RETRY_MAX_MS, delay * 2)
            }
        }

        void run()
        return () => {
            // Invalidate this cycle before the next effect run resumes it.
            pushEnrollGenerationRef.current += 1
            if (retryTimer !== null) {
                clearTimeout(retryTimer)
                retryTimer = null
            }
            // Deps such as the token also change on same-identity refreshes;
            // an interrupted cycle resumes on the next run of this effect with
            // the attempts it has left, so only a success, the attempt cap, or
            // a revoked/denied permission retires the once-per-identity gate
            // here.
            if (!finished) pushPromptedRef.current = false
        }
    }, [api, isPushSupported, pushPermission, subscribe, lastSubscribeFailedTerminally, token, resetPushEnrollment])

    const handleSseConnect = useCallback((info: { resumed: boolean }) => {
        // Clear disconnected state on successful connection
        reportSseConnect()

        const isFirstConnect = isFirstConnectRef.current
        const invalidationKeys = getAppSseResyncQueryKeys(info, isFirstConnect)

        // The hub replayed every event missed during the gap, so the caches
        // are already consistent - the full refetch below would only re-download
        // what the replay just delivered. First connects and long gaps arrive
        // with resumed=false and take the resync path.
        if (invalidationKeys.length === 0) {
            return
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
            ...invalidationKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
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
    }, [api, queryClient, selectedSessionId, startSync, endSync, reportSseConnect])

    const handleSseDisconnect = useCallback((reason: string) => {
        // Only show reconnecting banner if we've already connected once
        if (!isFirstConnectRef.current) {
            reportSseDisconnect(reason)
        }
        if (reason === 'closed') {
            handleSseClosed()
        }
    }, [handleSseClosed, reportSseDisconnect])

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
        onConnect: handleSessionSseConnect,
        onEvent: handleSseEvent
    })

    const streamConnected = globalSubscriptionId !== null
    const showReconnectingBanner = !streamConnected && !isSyncing && (Boolean(connectionError) || sseDisconnected || !isOnline)
    const showAuthRefreshBanner = streamConnected && !isSyncing && isOnline && Boolean(connectionError)
    // Transient states wait before showing; quick reconnects never flash.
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

    if (identityChangeReloading) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('authorizing')} className="text-sm" />
            </div>,
        )
    }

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
                error={discoveryRedirected ? AUTH_PROXY_REDIRECT_MESSAGE : undefined}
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

    // Discovery answered once, so a failed Access exchange (gateway error,
    // timeout, or verification outage) is transient rather than a lost
    // connection: the Cloudflare prompt keeps the connection status visible,
    // automatic retry running, and the token and passkey fallbacks reachable.
    if (connectionError && !token) {
        if (authSource.type === 'cloudflareAccess') {
            return withPwaBanner(
                <LoginPrompt
                    mode="cloudflare"
                    onLogin={setAccessToken}
                    onPasskeyLogin={setPasskeySession}
                    onRetryCloudflare={retryConnection}
                    onReauthenticateCloudflare={handleCloudflareReauth}
                    error={connectionMessage}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                />,
            )
        }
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
        const displayAuthError = authError === AUTH_FAILED_MESSAGE
            ? t('login.error.authFailed')
            : (authError ?? t('login.error.authFailed'))
        if (authSource.type === 'cloudflareAccess') {
            let cloudflareLogoutUrl: string | undefined
            if (authErrorStatus === 403) {
                const { origin, pathname } = window.location
                const logoutUrl = new URL('/cdn-cgi/access/logout', origin)
                // Return to the app without passing launch parameters to Cloudflare.
                const returnUrl = new URL(`${origin}${pathname}`)
                returnUrl.searchParams.set('cf_reauth', String(Date.now()))
                logoutUrl.searchParams.set('returnTo', returnUrl.toString())
                cloudflareLogoutUrl = logoutUrl.toString()
            }
            return withPwaBanner(
                <LoginPrompt
                    mode="cloudflare"
                    onLogin={setAccessToken}
                    onPasskeyLogin={setPasskeySession}
                    onRetryCloudflare={retryAuth}
                    onReauthenticateCloudflare={handleCloudflareReauth}
                    cloudflareLogoutUrl={cloudflareLogoutUrl}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                    error={displayAuthError}
                />,
            )
        }

        // If using an access token or passkey and auth failed, show login again
        if (authSource.type === 'accessToken' || authSource.type === 'passkey') {
            return withPwaBanner(
                <LoginPrompt
                    onLogin={setAccessToken}
                    onPasskeyLogin={setPasskeySession}
                    baseUrl={baseUrl}
                    serverUrl={serverUrl}
                    setServerUrl={setServerUrl}
                    clearServerUrl={clearServerUrl}
                    requireServerUrl={REQUIRE_SERVER_URL}
                    error={displayAuthError}
                />,
            )
        }

        // Telegram auth failed
        return withPwaBanner(
            <div className="p-4 space-y-3">
                <div className="text-base font-semibold">{t('login.title')}</div>
                <div className="text-sm text-red-600">
                    {displayAuthError}
                </div>
                <div className="text-xs text-[var(--app-hint)]">
                    Open this page from Telegram using the bot's "Open App" button (not "Open in browser").
                </div>
            </div>,
        )
    }

    // No identity-scoped consumer may render before boot reconciliation has
    // run for the identity the hub proved: the boot effect above opens the
    // gate once that settles. The document that requested a reload keeps its
    // outgoing tree until the navigation replaces it.
    if (!bootReady && !identityChangeDetectedRef.current) {
        return withPwaBanner(
            <div className="h-full flex items-center justify-center p-4">
                <LoadingState label={t('authorizing')} className="text-sm" />
            </div>,
        )
    }

    return (
        <AppContextProvider value={{ api, token, baseUrl, titleSuggestionAvailable, passkeyRegistrationAllowed }}>
            <VoiceProvider>
                <SyncingBanner isSyncing={revealSyncing} />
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
                        <Outlet />
                    </div>
                </div>
                <ToastContainer />
                <InstallPrompt />
            </VoiceProvider>
        </AppContextProvider>
    )
}
