import type { QueryClient } from '@tanstack/react-query'
import { decodeJwtIdentityKey } from '@/lib/authIdentity'
import { clearAllAskUserQuestionDrafts } from '@/lib/ask-user-question-drafts'
import { clearAllQueuedEditRecoveries } from '@/lib/queued-edit-recovery'
import { clearAllMessageWindows } from '@/lib/message-window-store'
import { clearAuthenticatedApiCaches } from '@/lib/swCachePolicy'
import { isTelegramApp, isTelegramEnvironment } from '@/hooks/useTelegram'

const MARKER_PREFIX = 'hapi:last-identity:'
const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'
const PASSKEY_SESSION_PREFIX = 'hapi_passkey_session::'

function markerKey(baseUrl: string): string {
    return `${MARKER_PREFIX}${baseUrl}`
}

function readShared(key: string): string | null {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

function readTab(key: string): string | null {
    try {
        return sessionStorage.getItem(key)
    } catch {
        return null
    }
}

function parseMarker(raw: string | null): string | null | undefined {
    if (raw === null) return undefined
    try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null) return null
        return typeof parsed === 'string' ? parsed : undefined
    } catch {
        return undefined
    }
}

function writeShared(baseUrl: string, identityKey: string | null): void {
    try {
        localStorage.setItem(markerKey(baseUrl), JSON.stringify(identityKey))
    } catch {
        // Storage errors are non-fatal: the current document still reloads.
    }
}

export function writeTabIdentityKey(baseUrl: string, identityKey: string | null): void {
    try {
        sessionStorage.setItem(markerKey(baseUrl), JSON.stringify(identityKey))
    } catch {
        // Storage errors are non-fatal: the current document still reloads.
    }
}

/**
 * The shared marker (localStorage, one per hub) names the identity whose
 * transient data is allowed to exist on this machine: shared stores such as
 * the authenticated CacheStorage and the service worker audience are owned by
 * every tab together. Undefined means no boot has committed an identity yet;
 * null names a signed-out boot.
 */
export function readLastIdentityKey(baseUrl: string): string | null | undefined {
    return parseMarker(readShared(markerKey(baseUrl)))
}

export function writeLastIdentityKey(baseUrl: string, identityKey: string | null): void {
    writeShared(baseUrl, identityKey)
}

/**
 * The tab marker (sessionStorage, one per hub) names the identity this
 * document's transient data belongs to. sessionStorage survives a reload but
 * dies with the tab, which is exactly the lifetime of in-tab stores such as
 * ask-user-question drafts, queued-edit recovery and message windows.
 */
export function readTabIdentityKey(baseUrl: string): string | null | undefined {
    return parseMarker(readTab(markerKey(baseUrl)))
}

function credentialFromUrl(): string | null {
    if (typeof window === 'undefined') return null
    const hash = new URLSearchParams(window.location.hash.slice(1))
    if (hash.has('token')) return hash.get('token') || null
    return new URLSearchParams(window.location.search).get('token') || null
}

/**
 * Identity known synchronously at boot from stored credentials, if any.
 * Telegram launch credentials outrank every stored credential, so when the
 * document opens in Telegram the stored credentials do not name the identity
 * that will authenticate; the boot check defers and reconciliation runs
 * against the identity auth settles on.
 */
export function identityKeyFromStoredCredentials(baseUrl: string): string | null | undefined {
    if (isTelegramApp() || isTelegramEnvironment()) return undefined
    const token = credentialFromUrl()
        ?? readShared(`${ACCESS_TOKEN_PREFIX}${baseUrl}`)
        ?? readShared(`${PASSKEY_SESSION_PREFIX}${baseUrl}`)
    if (token === null) return undefined
    return decodeJwtIdentityKey(token)
}

/** Durable-by-design state is never dropped here; it stays identity-partitioned. */
export function clearTabTransientStores(queryClient: QueryClient): void {
    queryClient.clear()
    clearAllMessageWindows()
    clearAllAskUserQuestionDrafts()
    clearAllQueuedEditRecoveries()
}

/** Adds the shared CacheStorage, which every tab of the hub reads and writes. */
export function clearTransientIdentityStores(queryClient: QueryClient): void {
    clearTabTransientStores(queryClient)
    void clearAuthenticatedApiCaches()
}

/**
 * Run once per boot. A marker that names another identity means the stores on
 * disk belong to a different identity, so they are dropped before any consumer
 * mounts. The shared check also covers tabs that never switched themselves
 * (a closed pending tab, or a sibling tab that booted first); the tab check
 * covers this document's own reload. When the identity is not known yet the
 * caller defers this until auth settles.
 */
export function reconcileIdentityOnBoot(
    baseUrl: string,
    currentIdentityKey: string | null | undefined,
    queryClient: QueryClient,
    onSharedClear?: () => void,
): boolean {
    if (currentIdentityKey === undefined) return false
    const sharedChanged = readLastIdentityKey(baseUrl) !== currentIdentityKey
    const tabChanged = readTabIdentityKey(baseUrl) !== currentIdentityKey
    if (sharedChanged) {
        clearTransientIdentityStores(queryClient)
        writeLastIdentityKey(baseUrl, currentIdentityKey)
        onSharedClear?.()
    } else if (tabChanged) {
        clearTabTransientStores(queryClient)
    } else {
        return false
    }
    writeTabIdentityKey(baseUrl, currentIdentityKey)
    return true
}

/**
 * The reload guard reads the tab marker: each document navigates at most once
 * per detected change, and the boot that catches up writes the marker. A
 * shared marker would let a sibling tab's earlier switch suppress this tab's
 * reload.
 */
export function identityChangeNeedsReload(baseUrl: string, nextIdentityKey: string | null): boolean {
    return readTabIdentityKey(baseUrl) !== nextIdentityKey
}

export function reloadForIdentityChange(): void {
    window.location.reload()
}
