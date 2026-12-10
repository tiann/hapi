import type { QueryClient } from '@tanstack/react-query'
import { decodeJwtIdentityKey } from '@/lib/authIdentity'
import { clearAllAskUserQuestionDrafts } from '@/lib/ask-user-question-drafts'
import { clearAllQueuedEditRecoveries } from '@/lib/queued-edit-recovery'
import { clearAllMessageWindows } from '@/lib/message-window-store'
import { clearAuthenticatedApiCaches } from '@/lib/swCachePolicy'

const MARKER_PREFIX = 'hapi:last-identity:'
const ACCESS_TOKEN_PREFIX = 'hapi_access_token::'
const PASSKEY_SESSION_PREFIX = 'hapi_passkey_session::'

function markerKey(baseUrl: string): string {
    return `${MARKER_PREFIX}${baseUrl}`
}

function readStorage(key: string): string | null {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

/**
 * The marker names the identity whose transient data is allowed to exist on
 * disk. Undefined means no boot has committed an identity yet; null names a
 * signed-out boot. It is scoped by hub origin so separate hubs never share it.
 */
export function readLastIdentityKey(baseUrl: string): string | null | undefined {
    const raw = readStorage(markerKey(baseUrl))
    if (raw === null) return undefined
    try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null) return null
        return typeof parsed === 'string' ? parsed : undefined
    } catch {
        return undefined
    }
}

export function writeLastIdentityKey(baseUrl: string, identityKey: string | null): void {
    try {
        localStorage.setItem(markerKey(baseUrl), JSON.stringify(identityKey))
    } catch {
        // Storage errors are non-fatal: the current document still reloads.
    }
}

function credentialFromUrl(): string | null {
    if (typeof window === 'undefined') return null
    const hash = new URLSearchParams(window.location.hash.slice(1))
    if (hash.has('token')) return hash.get('token') || null
    return new URLSearchParams(window.location.search).get('token') || null
}

/** Identity known synchronously at boot from stored credentials, if any. */
export function identityKeyFromStoredCredentials(baseUrl: string): string | null | undefined {
    const token = credentialFromUrl()
        ?? readStorage(`${ACCESS_TOKEN_PREFIX}${baseUrl}`)
        ?? readStorage(`${PASSKEY_SESSION_PREFIX}${baseUrl}`)
    if (token === null) return undefined
    return decodeJwtIdentityKey(token)
}

/** Transient state belongs to one identity; durable drafts and read state stay partitioned. */
export function clearTransientIdentityStores(queryClient: QueryClient): void {
    queryClient.clear()
    clearAllMessageWindows()
    clearAllAskUserQuestionDrafts()
    clearAllQueuedEditRecoveries()
    void clearAuthenticatedApiCaches()
}

/**
 * Run once per boot. A differing marker means the stores on disk belong to a
 * different identity, so they are dropped before any consumer mounts. When the
 * identity is not known yet the caller defers this until auth settles.
 */
export function reconcileIdentityOnBoot(
    baseUrl: string,
    currentIdentityKey: string | null | undefined,
    queryClient: QueryClient,
    onCleared?: () => void,
): boolean {
    if (currentIdentityKey === undefined) return false
    if (readLastIdentityKey(baseUrl) === currentIdentityKey) return false
    clearTransientIdentityStores(queryClient)
    writeLastIdentityKey(baseUrl, currentIdentityKey)
    onCleared?.()
    return true
}

/** The marker is updated by the boot that caught up, so a switch navigates at most once. */
export function identityChangeNeedsReload(baseUrl: string, nextIdentityKey: string | null): boolean {
    return readLastIdentityKey(baseUrl) !== nextIdentityKey
}

export function reloadForIdentityChange(): void {
    window.location.reload()
}
