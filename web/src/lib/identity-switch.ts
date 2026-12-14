import type { QueryClient } from '@tanstack/react-query'
import { clearAllAskUserQuestionDrafts } from '@/lib/ask-user-question-drafts'
import { clearAllQueuedEditRecoveries } from '@/lib/queued-edit-recovery'
import { clearAllMessageWindows } from '@/lib/message-window-store'
import { clearAuthenticatedApiCaches } from '@/lib/swCachePolicy'

const MARKER_PREFIX = 'hapi:last-identity:'
const REVISION_PREFIX = 'hapi:last-identity-rev:'
const CREDENTIAL_PREFIX = 'hapi:credential-identity:'

function markerKey(baseUrl: string): string {
    return `${MARKER_PREFIX}${baseUrl}`
}

function revisionKey(baseUrl: string): string {
    return `${REVISION_PREFIX}${baseUrl}`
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

export function readLastIdentityRevision(baseUrl: string): number | undefined {
    const raw = readShared(revisionKey(baseUrl))
    if (raw === null) return undefined
    const parsed = Number(raw)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

function writeShared(baseUrl: string, identityKey: string | null): void {
    try {
        localStorage.setItem(markerKey(baseUrl), JSON.stringify(identityKey))
        const nextRevision = Math.max((readLastIdentityRevision(baseUrl) ?? 0) + 1, Date.now())
        localStorage.setItem(revisionKey(baseUrl), String(nextRevision))
    } catch {
        // Storage errors are non-fatal: the current document still reloads.
    }
}

/**
 * A sign-in that several tabs read from one place: Access tabs share the
 * browser's Access session, and token and passkey tabs share this browser's
 * stored sign-in. A Telegram launch belongs to its own tab.
 */
export type SharedCredential = 'access' | 'stored'

export function sharedCredentialOf(
    sourceType: 'telegram' | 'accessToken' | 'cloudflareAccess' | 'passkey' | undefined,
): SharedCredential | null {
    if (sourceType === 'cloudflareAccess') return 'access'
    if (sourceType === 'accessToken' || sourceType === 'passkey') return 'stored'
    return null
}

export function credentialIdentityStorageKey(baseUrl: string, credential: SharedCredential): string {
    return `${CREDENTIAL_PREFIX}${credential}:${baseUrl}`
}

/**
 * The credential record (localStorage, one per hub and shared credential)
 * holds the last answer the hub gave for that credential: the identity it
 * validated, or null once it was rejected or signed out. Every tab that
 * signed in through the credential compares its own identity with the record,
 * so one tab's outcome reaches all of them whichever tab owns the shared
 * marker. Undefined means no tab has recorded an answer yet.
 */
export function readCredentialIdentity(baseUrl: string, credential: SharedCredential): string | null | undefined {
    const raw = readCredentialRecord(baseUrl, credential)
    if (raw === null) return undefined
    try {
        const parsed = JSON.parse(raw) as { identity?: unknown } | null
        const identity = parsed && typeof parsed === 'object' ? parsed.identity : undefined
        return identity === null || typeof identity === 'string' ? identity : undefined
    } catch {
        return undefined
    }
}

/** The stored record as written. Every write changes it, so comparing two reads tells whether an answer arrived in between. */
export function readCredentialRecord(baseUrl: string, credential: SharedCredential): string | null {
    return readShared(credentialIdentityStorageKey(baseUrl, credential))
}

export function writeCredentialIdentity(baseUrl: string, credential: SharedCredential, identityKey: string | null): void {
    try {
        const key = credentialIdentityStorageKey(baseUrl, credential)
        let previous = 0
        try {
            const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as { rev?: unknown } | null
            if (parsed && typeof parsed.rev === 'number' && Number.isSafeInteger(parsed.rev)) previous = parsed.rev
        } catch {
            // A malformed record is replaced.
        }
        localStorage.setItem(key, JSON.stringify({ identity: identityKey, rev: previous + 1 }))
    } catch {
        // Storage errors are non-fatal: each tab still learns the outcome from the hub.
    }
}

/**
 * Records the hub's refusal of a shared credential that some tab still holds
 * an identity for, so every such tab retires. `observedRecord` is the record
 * the caller read before it asked the hub: a record written since is a newer
 * answer and is left alone. A marker owned by the refused identity is cleared
 * with it. Returns whether a refusal was recorded.
 */
export function recordCredentialRefusal(baseUrl: string, credential: SharedCredential, observedRecord: string | null): boolean {
    if (readCredentialRecord(baseUrl, credential) !== observedRecord) return false
    const identity = readCredentialIdentity(baseUrl, credential)
    if (typeof identity !== 'string') return false
    writeCredentialIdentity(baseUrl, credential, null)
    if (readLastIdentityKey(baseUrl) === identity) writeLastIdentityKey(baseUrl, null)
    void clearAuthenticatedApiCaches()
    return true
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
