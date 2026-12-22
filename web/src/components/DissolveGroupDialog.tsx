import { useSyncExternalStore } from 'react'
import { MutationObserver, useMutation, useQueryClient } from '@tanstack/react-query'
import { ApiError, type ApiClient } from '@/api/client'
import type { SessionSummary } from '@/types/api'
import { useTranslation } from '@/lib/use-translation'
import { useAddToast } from '@/lib/toast-context'
import { queryKeys } from '@/lib/query-keys'
import { randomId } from '@/lib/randomId'
import { summarizeGroupDissolve } from '@/lib/sessionGroups'
import { sessionArchiveMutationKey } from '@/hooks/mutations/useSessionActions'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { isArchivable } from '@/components/ProjectGroupRow'

function isGroupMembershipChangedError(error: unknown): boolean {
    return error instanceof ApiError && error.status === 409 && error.code === 'group-membership-changed'
}

/**
 * Sessions of a group whose archive was requested and not yet confirmed by
 * the hub, kept per hub and namespace in the browser so a reload does not lose
 * a cleanup retry. Each dissolve attempt writes its own unique key under
 * `hapi.dissolve-unconfirmed.v1:<scope>:attempt:<id>` so concurrent tabs never
 * read-modify-write or overwrite one another; a rejected 409 deletes only its
 * own attempt key while confirmed archive success removes all attempt keys for
 * that session (and strips it from any pre-upgrade legacy map). Lookups flatten
 * all entries through a per-scope cache so mounted rows only re-render when
 * their own retry state flips.
 */
const UNCONFIRMED_STORAGE_PREFIX = 'hapi.dissolve-unconfirmed.v1:'
const ATTEMPT_KEY_MARKER = ':attempt:'
const PENDING_KEY_MARKER = ':pending:'
const PENDING_HEARTBEAT_MS = 30_000
const EMPTY_IDS: ReadonlySet<string> = new Set()

type CachedUnconfirmedScope = {
    storageLength: number
    legacyRaw: string | null
    ids: Set<string>
}

/** In-memory fallback per scope (`attemptId -> sessionId`) when storage is unavailable. */
const unsavedAttemptsByScope = new Map<string, Map<string, string>>()
const cachedUnconfirmedByScope = new Map<string, CachedUnconfirmedScope>()
/**
 * Live pending dissolve attempts owned by this tab: protected cross-tab by an
 * exclusive Web Lock when `navigator.locks` is available (survives tab freeze
 * and releases automatically on tab crash/close) plus periodic heartbeats, and
 * promoted synchronously to `:attempt:` retry keys if the tab reloads or closes.
 */
type InFlightPendingAttempt = {
    scope: string | null
    sessionId: string
    lockOwned: boolean
    releaseLock: (() => void) | null
}
const inFlightPendingAttempts = new Map<string, InFlightPendingAttempt>()
const unconfirmedListeners = new Set<() => void>()
let storageListenerAttached = false
let unloadListenersAttached = false
let pendingHeartbeatTimer: ReturnType<typeof setInterval> | null = null

function legacyStorageKey(scope: string): string {
    return UNCONFIRMED_STORAGE_PREFIX + scope
}

function attemptKeyPrefix(scope: string): string {
    return `${UNCONFIRMED_STORAGE_PREFIX}${scope}${ATTEMPT_KEY_MARKER}`
}

function pendingKeyPrefix(scope: string): string {
    return `${UNCONFIRMED_STORAGE_PREFIX}${scope}${PENDING_KEY_MARKER}`
}

type PendingRecord = {
    sessionId: string
    updatedAt: number
    lockOwned: boolean
}

function encodePendingValue(sessionId: string, updatedAt = Date.now(), lockOwned = false): string {
    return JSON.stringify({ sessionId, updatedAt, lockOwned })
}

function parsePendingValue(raw: string | null): PendingRecord | null {
    if (!raw) return null
    try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const record = parsed as {
                sessionId?: unknown
                updatedAt?: unknown
                startedAt?: unknown
                lockOwned?: unknown
            }
            const ts = typeof record.updatedAt === 'number'
                ? record.updatedAt
                : (typeof record.startedAt === 'number' ? record.startedAt : 0)
            if (typeof record.sessionId === 'string') {
                return {
                    sessionId: record.sessionId,
                    updatedAt: ts,
                    lockOwned: record.lockOwned === true
                }
            }
        }
    } catch { /* fall through */ }
    return { sessionId: raw, updatedAt: 0, lockOwned: false }
}

function getWebLocks(): LockManager | null {
    if (typeof navigator === 'undefined') return null
    const locks = navigator.locks
    return locks && typeof locks.request === 'function' ? locks : null
}

async function acquirePendingLock(key: string): Promise<(() => void) | null> {
    const locks = getWebLocks()
    if (!locks) return null
    return await new Promise<(() => void) | null>((resolve) => {
        let resolved = false
        const finish = (release: (() => void) | null) => {
            if (resolved) return
            resolved = true
            resolve(release)
        }
        try {
            void locks.request(key, () => new Promise<void>((release) => {
                finish(release)
            })).catch(() => finish(null))
        } catch {
            finish(null)
        }
    })
}

async function isPendingLockHeld(key: string): Promise<boolean> {
    const locks = getWebLocks()
    if (!locks) return false
    try {
        return await locks.request(key, { ifAvailable: true }, (lock) => lock === null)
    } catch {
        // Fail safe: if lock inspection fails, treat the pending attempt as still live.
        return true
    }
}

function refreshInFlightPendingHeartbeats(): void {
    if (inFlightPendingAttempts.size === 0) return
    const now = Date.now()
    for (const [attemptId, { scope, sessionId, lockOwned }] of inFlightPendingAttempts.entries()) {
        if (!scope) continue
        try {
            localStorage.setItem(
                pendingKeyPrefix(scope) + attemptId,
                encodePendingValue(sessionId, now, lockOwned)
            )
            invalidateScopeCache(scope)
        } catch { /* ignore */ }
    }
}

function handleVisibilityHeartbeatRefresh(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refreshInFlightPendingHeartbeats()
    }
}

function promoteInFlightPendingOnUnload(): void {
    if (inFlightPendingAttempts.size === 0) return
    const pending = [...inFlightPendingAttempts.entries()]
    inFlightPendingAttempts.clear()
    syncPendingLifecycle()
    for (const [attemptId, { scope, sessionId, releaseLock }] of pending) {
        if (scope) {
            try {
                // Write the persistent failed-retry key before deleting `:pending:`
                // and releasing the lock so reload never drops cleanup visibility.
                localStorage.setItem(attemptKeyPrefix(scope) + attemptId, sessionId)
                localStorage.removeItem(pendingKeyPrefix(scope) + attemptId)
                invalidateScopeCache(scope)
            } catch { /* ignore */ }
        }
        releaseLock?.()
    }
    notifyUnconfirmedChange()
}

function syncPendingLifecycle(): void {
    const hasPending = inFlightPendingAttempts.size > 0
    if (typeof window !== 'undefined') {
        if (hasPending && !unloadListenersAttached) {
            window.addEventListener('pagehide', promoteInFlightPendingOnUnload)
            window.addEventListener('beforeunload', promoteInFlightPendingOnUnload)
            if (typeof document !== 'undefined') {
                document.addEventListener('visibilitychange', handleVisibilityHeartbeatRefresh)
                document.addEventListener('freeze', refreshInFlightPendingHeartbeats)
                document.addEventListener('resume', refreshInFlightPendingHeartbeats)
            }
            unloadListenersAttached = true
        } else if (!hasPending && unloadListenersAttached) {
            window.removeEventListener('pagehide', promoteInFlightPendingOnUnload)
            window.removeEventListener('beforeunload', promoteInFlightPendingOnUnload)
            if (typeof document !== 'undefined') {
                document.removeEventListener('visibilitychange', handleVisibilityHeartbeatRefresh)
                document.removeEventListener('freeze', refreshInFlightPendingHeartbeats)
                document.removeEventListener('resume', refreshInFlightPendingHeartbeats)
            }
            unloadListenersAttached = false
        }
    }
    if (hasPending && !pendingHeartbeatTimer) {
        pendingHeartbeatTimer = setInterval(refreshInFlightPendingHeartbeats, PENDING_HEARTBEAT_MS)
    } else if (!hasPending && pendingHeartbeatTimer) {
        clearInterval(pendingHeartbeatTimer)
        pendingHeartbeatTimer = null
    }
}

function notifyUnconfirmedChange(): void {
    for (const listener of unconfirmedListeners) {
        listener()
    }
}

function extractScopeFromStorageKey(key: string): string {
    const rest = key.slice(UNCONFIRMED_STORAGE_PREFIX.length)
    const attemptIdx = rest.indexOf(ATTEMPT_KEY_MARKER)
    const pendingIdx = rest.indexOf(PENDING_KEY_MARKER)
    const markerIdx = attemptIdx >= 0 && pendingIdx >= 0
        ? Math.min(attemptIdx, pendingIdx)
        : Math.max(attemptIdx, pendingIdx)
    return markerIdx >= 0 ? rest.slice(0, markerIdx) : rest
}

function handleStorageEvent(event: StorageEvent): void {
    if (event.key === null) {
        cachedUnconfirmedByScope.clear()
        notifyUnconfirmedChange()
        return
    }
    if (!event.key.startsWith(UNCONFIRMED_STORAGE_PREFIX)) return
    cachedUnconfirmedByScope.delete(extractScopeFromStorageKey(event.key))
    notifyUnconfirmedChange()
}

function syncStorageListener(): void {
    if (typeof window === 'undefined') return
    const shouldAttach = unconfirmedListeners.size > 0
    if (shouldAttach && !storageListenerAttached) {
        cachedUnconfirmedByScope.clear()
        window.addEventListener('storage', handleStorageEvent)
        storageListenerAttached = true
    } else if (!shouldAttach && storageListenerAttached) {
        window.removeEventListener('storage', handleStorageEvent)
        storageListenerAttached = false
        cachedUnconfirmedByScope.clear()
    }
}

function subscribeUnconfirmedChange(listener: () => void): () => void {
    unconfirmedListeners.add(listener)
    syncStorageListener()
    return () => {
        unconfirmedListeners.delete(listener)
        syncStorageListener()
    }
}

function parseLegacyBuckets(raw: string | null): Record<string, string[]> {
    if (!raw) return {}
    try {
        const stored: unknown = JSON.parse(raw)
        if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
        const result: Record<string, string[]> = {}
        for (const [leaderId, ids] of Object.entries(stored as Record<string, unknown>)) {
            if (!Array.isArray(ids)) continue
            const valid = ids.filter((id): id is string => typeof id === 'string')
            if (valid.length > 0) result[leaderId] = valid
        }
        return result
    } catch { return {} }
}

function scanScopeIds(scope: string | null): ReadonlySet<string> {
    const unsaved = unsavedAttemptsByScope.get(scope ?? '')
    if (!scope) {
        if (!unsaved || unsaved.size === 0) return EMPTY_IDS
        return new Set(unsaved.values())
    }

    let storageLength: number
    let legacyRaw: string | null
    try {
        storageLength = localStorage.length
        legacyRaw = localStorage.getItem(legacyStorageKey(scope))
    } catch {
        return unsaved && unsaved.size > 0 ? new Set(unsaved.values()) : EMPTY_IDS
    }

    const useCache = storageListenerAttached
    const cached = useCache ? cachedUnconfirmedByScope.get(scope) : undefined
    if (cached && cached.storageLength === storageLength && cached.legacyRaw === legacyRaw) {
        return cached.ids
    }

    const ids = new Set<string>()
    if (unsaved) {
        for (const sessionId of unsaved.values()) ids.add(sessionId)
    }
    const legacy = parseLegacyBuckets(legacyRaw)
    for (const bucket of Object.values(legacy)) {
        for (const id of bucket) ids.add(id)
    }
    const attemptPrefix = attemptKeyPrefix(scope)
    const pendingPrefix = pendingKeyPrefix(scope)
    try {
        for (let i = 0; i < localStorage.length; i += 1) {
            const key = localStorage.key(i)
            if (!key) continue
            if (key.startsWith(attemptPrefix)) {
                const value = localStorage.getItem(key)
                if (value) ids.add(value)
            } else if (key.startsWith(pendingPrefix)) {
                const parsed = parsePendingValue(localStorage.getItem(key))
                if (parsed?.sessionId) ids.add(parsed.sessionId)
            }
        }
    } catch { /* ignore storage read failure */ }

    if (useCache) {
        cachedUnconfirmedByScope.set(scope, { storageLength, legacyRaw, ids })
    }
    return ids
}

function invalidateScopeCache(scope: string | null): void {
    if (scope) cachedUnconfirmedByScope.delete(scope)
}

function readAllUnconfirmedIds(scope: string | null): ReadonlySet<string> {
    return scanScopeIds(scope)
}

export function hasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return readAllUnconfirmedIds(scope).has(sessionId)
}

/**
 * Subscribes only to whether `sessionId` has a pending cleanup retry so updates
 * for unrelated sessions leave this row's snapshot unchanged.
 */
export function useHasUnconfirmedArchive(scope: string | null, sessionId: string): boolean {
    return useSyncExternalStore(
        subscribeUnconfirmedChange,
        () => hasUnconfirmedArchive(scope, sessionId),
        () => false
    )
}

export type CapturedPendingKey = {
    key: string
    updatedAt: number
    lockOwned: boolean
}

export type UnconfirmedArchiveSnapshot = {
    scope: string | null
    sessionId: string
    attemptKeys: string[]
    pendingKeys: CapturedPendingKey[]
    unsavedAttemptIds: string[]
    hadLegacyEntry: boolean
}

/**
 * Captures the failed retry records (and any lock-verified abandoned pending
 * records) that already exist for `sessionId` when an archive request begins.
 * Cross-tab `:pending:` attempts whose abandonment cannot be proved via Web
 * Locks (e.g. plain HTTP where `navigator.locks` is unavailable and a suspended
 * tab cannot heartbeat) stay protected until their owner settles or promotes
 * them on `pagehide`/`beforeunload`.
 */
export async function captureUnconfirmedArchiveSnapshot(
    scope: string | null,
    sessionId: string
): Promise<UnconfirmedArchiveSnapshot> {
    const attemptKeys: string[] = []
    const pendingKeys: CapturedPendingKey[] = []
    const unsavedAttemptIds: string[] = []
    let hadLegacyEntry = false

    const unsaved = unsavedAttemptsByScope.get(scope ?? '')
    if (unsaved) {
        for (const [attemptId, sid] of unsaved.entries()) {
            if (sid === sessionId && !inFlightPendingAttempts.has(attemptId)) {
                unsavedAttemptIds.push(attemptId)
            }
        }
    }

    if (scope) {
        const attemptPrefix = attemptKeyPrefix(scope)
        const pendingPrefix = pendingKeyPrefix(scope)
        const pendingCandidates: Array<{ key: string; record: PendingRecord }> = []
        try {
            for (let i = 0; i < localStorage.length; i += 1) {
                const key = localStorage.key(i)
                if (!key) continue
                if (key.startsWith(attemptPrefix)) {
                    if (localStorage.getItem(key) === sessionId) {
                        attemptKeys.push(key)
                    }
                } else if (key.startsWith(pendingPrefix)) {
                    const attemptId = key.slice(pendingPrefix.length)
                    if (inFlightPendingAttempts.has(attemptId)) continue
                    const parsed = parsePendingValue(localStorage.getItem(key))
                    if (parsed?.sessionId === sessionId) {
                        pendingCandidates.push({ key, record: parsed })
                    }
                }
            }
            const legacyRaw = localStorage.getItem(legacyStorageKey(scope))
            if (legacyRaw !== null) {
                const legacy = parseLegacyBuckets(legacyRaw)
                hadLegacyEntry = Object.values(legacy).some(ids => ids.includes(sessionId))
            }
        } catch { /* ignore */ }

        const hasWebLocks = getWebLocks() !== null
        for (const { key, record } of pendingCandidates) {
            if (record.lockOwned && hasWebLocks) {
                if (await isPendingLockHeld(key)) continue
                pendingKeys.push({ key, updatedAt: record.updatedAt, lockOwned: true })
            } else {
                // Plain HTTP without Web Locks: capture the observed timestamp
                // so a hub-confirmed retry can retire an abandoned crashed-tab
                // record while still preserving any live tab that renews its
                // heartbeat; suspended tabs whose delayed archive later fails
                // Runner cleanup remain protected server-side by the hub's
                // persisted `metadata.archiveCleanupUnconfirmed` flag.
                pendingKeys.push({ key, updatedAt: record.updatedAt, lockOwned: false })
            }
        }
    }

    return { scope, sessionId, attemptKeys, pendingKeys, unsavedAttemptIds, hadLegacyEntry }
}

function storeUnconfirmedRetryRecord(
    scope: string | null,
    attemptId: string,
    sessionId: string,
    kind: 'pending' | 'attempt',
    lockOwned = false
): void {
    if (scope) {
        const key = (kind === 'pending' ? pendingKeyPrefix(scope) : attemptKeyPrefix(scope)) + attemptId
        const value = kind === 'pending' ? encodePendingValue(sessionId, Date.now(), lockOwned) : sessionId
        try {
            localStorage.setItem(key, value)
            invalidateScopeCache(scope)
            notifyUnconfirmedChange()
            return
        } catch { /* e.g. quota: keep the retry for this page at least */ }
    }
    const scopeKey = scope ?? ''
    let map = unsavedAttemptsByScope.get(scopeKey)
    if (!map) {
        map = new Map()
        unsavedAttemptsByScope.set(scopeKey, map)
    }
    map.set(attemptId, sessionId)
    invalidateScopeCache(scope)
    notifyUnconfirmedChange()
}

async function beginUnconfirmedArchiveAttempt(
    scope: string | null,
    sessionId: string
): Promise<{ attemptId: string; snapshot: UnconfirmedArchiveSnapshot }> {
    const snapshot = await captureUnconfirmedArchiveSnapshot(scope, sessionId)
    const attemptId = randomId()
    const releaseLock = scope ? await acquirePendingLock(pendingKeyPrefix(scope) + attemptId) : null
    const lockOwned = releaseLock !== null
    inFlightPendingAttempts.set(attemptId, { scope, sessionId, lockOwned, releaseLock })
    syncPendingLifecycle()
    storeUnconfirmedRetryRecord(scope, attemptId, sessionId, 'pending', lockOwned)
    return { attemptId, snapshot }
}

async function completeUnconfirmedArchiveAttempt(
    scope: string | null,
    attemptId: string,
    snapshot: UnconfirmedArchiveSnapshot
): Promise<void> {
    // Always remove the current attempt by ID from both memory and storage so
    // a heartbeat write after initial quota failure can never be left behind.
    removeUnconfirmedArchiveAttempt(scope, attemptId)
    await clearCapturedUnconfirmedArchive(snapshot)
}

function failUnconfirmedArchiveAttempt(scope: string | null, attemptId: string, sessionId: string): void {
    // Persist the failed retry under a fresh `:attempt:` key before deleting
    // `:pending:` and releasing its lock so retry visibility never flickers off.
    storeUnconfirmedRetryRecord(scope, randomId(), sessionId, 'attempt')
    removeUnconfirmedArchiveAttempt(scope, attemptId)
}

function removeUnconfirmedArchiveAttempt(scope: string | null, attemptId: string): void {
    const pending = inFlightPendingAttempts.get(attemptId)
    inFlightPendingAttempts.delete(attemptId)
    syncPendingLifecycle()
    let changed = false
    const scopeKey = scope ?? ''
    const unsaved = unsavedAttemptsByScope.get(scopeKey)
    if (unsaved?.delete(attemptId)) {
        changed = true
        if (unsaved.size === 0) unsavedAttemptsByScope.delete(scopeKey)
    }
    if (scope) {
        for (const key of [pendingKeyPrefix(scope) + attemptId, attemptKeyPrefix(scope) + attemptId]) {
            try {
                if (localStorage.getItem(key) !== null) {
                    localStorage.removeItem(key)
                    changed = true
                }
            } catch { /* ignore */ }
        }
    }
    pending?.releaseLock?.()
    if (!changed) return
    invalidateScopeCache(scope)
    notifyUnconfirmedChange()
}

export async function clearCapturedUnconfirmedArchive(
    snapshot: UnconfirmedArchiveSnapshot
): Promise<void> {
    const { scope, sessionId } = snapshot
    let changed = false
    const scopeKey = scope ?? ''
    const unsaved = unsavedAttemptsByScope.get(scopeKey)
    if (unsaved && snapshot.unsavedAttemptIds.length > 0) {
        for (const attemptId of snapshot.unsavedAttemptIds) {
            if (unsaved.delete(attemptId)) changed = true
        }
        if (unsaved.size === 0) unsavedAttemptsByScope.delete(scopeKey)
    }

    if (scope) {
        const pendingPrefix = pendingKeyPrefix(scope)
        const locks = getWebLocks()
        try {
            for (const key of snapshot.attemptKeys) {
                if (localStorage.getItem(key) === sessionId) {
                    localStorage.removeItem(key)
                    changed = true
                }
            }
            for (const { key, updatedAt, lockOwned } of snapshot.pendingKeys) {
                const attemptId = key.slice(pendingPrefix.length)
                if (inFlightPendingAttempts.has(attemptId)) continue
                if (lockOwned && locks) {
                    try {
                        await locks.request(key, { ifAvailable: true }, (lock) => {
                            if (!lock) return
                            const latest = parsePendingValue(localStorage.getItem(key))
                            if (latest?.sessionId === sessionId && latest.updatedAt === updatedAt) {
                                localStorage.removeItem(key)
                                changed = true
                            }
                        })
                    } catch { /* ignore */ }
                } else {
                    const latest = parsePendingValue(localStorage.getItem(key))
                    if (latest?.sessionId === sessionId && latest.updatedAt === updatedAt) {
                        localStorage.removeItem(key)
                        changed = true
                    }
                }
            }

            if (snapshot.hadLegacyEntry) {
                const lKey = legacyStorageKey(scope)
                const legacyRaw = localStorage.getItem(lKey)
                if (legacyRaw !== null) {
                    const current = parseLegacyBuckets(legacyRaw)
                    let legacyChanged = false
                    const next: Record<string, string[]> = {}
                    for (const [leaderId, ids] of Object.entries(current)) {
                        const filtered = ids.filter(id => id !== sessionId)
                        if (filtered.length !== ids.length) legacyChanged = true
                        if (filtered.length > 0) next[leaderId] = filtered
                    }
                    if (legacyChanged) {
                        localStorage.setItem(lKey, JSON.stringify(next))
                        changed = true
                    }
                }
            }
        } catch { /* ignore */ }
    }

    if (!changed) return
    invalidateScopeCache(scope)
    notifyUnconfirmedChange()
}

export async function clearUnconfirmedArchive(scope: string | null, sessionId: string): Promise<void> {
    await clearCapturedUnconfirmedArchive(await captureUnconfirmedArchiveSnapshot(scope, sessionId))
}

/** A spawned session the hub has created whose agent has not connected yet. */
const STARTING_MEMBER_WINDOW_MS = 2 * 60_000
function isStarting(session: SessionSummary, now: number): boolean {
    return !session.active
        && !session.metadata?.lifecycleState
        && now - (session.createdAt ?? 0) < STARTING_MEMBER_WINDOW_MS
}

/**
 * Sessions dissolving the group led by `leader` would archive: every running
 * (or unconfirmed) member, then the leader if it is running or unconfirmed.
 * Empty when there is nothing left to dissolve.
 */
export function getGroupDissolveTargets(
    leader: SessionSummary,
    members: readonly SessionSummary[],
    scope: string | null
): { members: SessionSummary[]; leader: SessionSummary[]; live: SessionSummary[] } {
    const unconfirmed = readAllUnconfirmedIds(scope)
    const targetMembers = members.filter(member => isArchivable(member) || unconfirmed.has(member.id))
    const liveLeader = isArchivable(leader) || unconfirmed.has(leader.id) ? [leader] : []
    return { members: targetMembers, leader: liveLeader, live: [...targetMembers, ...liveLeader] }
}

/**
 * Whether the leader's menu offers Dissolve group: a member is left to archive
 * or still starting, or an earlier dissolve owes the leader a retry. A running
 * leader with only archived members is just Archive.
 */
export function canDissolveGroup(
    leader: SessionSummary,
    members: readonly SessionSummary[],
    scope: string | null,
    now: number
): boolean {
    if (getGroupDissolveTargets(leader, members, scope).members.length > 0) return true
    if (readAllUnconfirmedIds(scope).has(leader.id)) return true
    return isArchivable(leader) && members.some(member => isStarting(member, now))
}

/**
 * Confirms and runs dissolving a session group: archives its members, then
 * its leader. The group is only the spawn relationship, so nothing else has
 * to be removed, and the archived sessions stay grouped in the list.
 *
 * `members` is every member of the leader, not only the rows the list shows.
 * Opened from the leader row's action menu.
 */
export function DissolveGroupDialog(props: {
    leader: SessionSummary
    members: readonly SessionSummary[]
    leaderTitle: string
    api: ApiClient | null
    onClose: () => void
}) {
    const { leader, api, leaderTitle, onClose } = props
    const { t } = useTranslation()
    const addToast = useAddToast()
    const queryClient = useQueryClient()
    const scope = api?.getReadStateScope?.() ?? null
    const { members: targetMembers, leader: liveLeader, live } = getGroupDissolveTargets(leader, props.members, scope)

    const dissolve = useMutation({
        mutationFn: async () => {
            if (!api) return
            const report = (body: string) => addToast({ title: t('dialog.archive.error'), body, sessionId: '', url: '' })
            // Per-session archive key so row spinners and the delete dialog's
            // waiting-for-archive guard see each request.
            // Recorded under a unique per-attempt key before the request so
            // concurrent tabs never overwrite each other; confirmed success
            // clears only the keys present when this request started plus its
            // own key (preserving retries recorded after an in-place reopen),
            // while a 409 deletes only this attempt's key.
            const archive = async (session: SessionSummary, expectedGroupLeaderId: string | null) => {
                const { attemptId, snapshot } = await beginUnconfirmedArchiveAttempt(scope, session.id)
                const observer = new MutationObserver(queryClient, {
                    mutationKey: sessionArchiveMutationKey(session.id),
                    mutationFn: () => api.archiveSession(session.id, { expectedGroupLeaderId })
                })
                try {
                    await observer.mutate()
                    await completeUnconfirmedArchiveAttempt(scope, attemptId, snapshot)
                } catch (error) {
                    if (isGroupMembershipChangedError(error)) {
                        removeUnconfirmedArchiveAttempt(scope, attemptId)
                    } else {
                        failUnconfirmedArchiveAttempt(scope, attemptId, session.id)
                    }
                    throw error
                } finally {
                    observer.reset()
                }
            }
            // Members first. A member that could not be stopped may still be
            // working, and its reply reaches the operator through the leader,
            // so the leader keeps running until every member is archived.
            const memberResults = await Promise.allSettled(
                targetMembers.map(member => archive(member, leader.id))
            )
            const membershipChanged = memberResults.some(
                result => result.status === 'rejected' && isGroupMembershipChangedError(result.reason)
            )
            const failed = memberResults.filter(
                result => result.status === 'rejected' && !isGroupMembershipChangedError(result.reason)
            ).length
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            if (failed > 0) {
                report(t('dialog.dissolveGroup.membersFailed', { n: failed, total: memberResults.length }))
                return
            }
            if (membershipChanged) {
                report(t('dialog.dissolveGroup.membershipChanged'))
                return
            }
            if (liveLeader.length === 0) return

            // Ask the hub again: the leader may have spawned another member
            // since the confirmation, an archived member can be reopened from
            // another client, or another client may have moved leadership.
            let running: number
            let leaderStillLeads: boolean
            try {
                const { sessions } = await api.getSessions()
                const now = api.hubClock?.now() ?? Date.now()
                const freshLeader = sessions.find(session => session.id === leader.id)
                leaderStillLeads = !freshLeader || !freshLeader.metadata?.groupLeaderId
                const currentUnconfirmed = readAllUnconfirmedIds(scope)
                running = sessions.filter(session => session.id !== leader.id
                    && session.metadata?.groupLeaderId === leader.id
                    && (isArchivable(session) || isStarting(session, now) || currentUnconfirmed.has(session.id))).length
            } catch {
                report(t('dialog.dissolveGroup.uncheckedMembers'))
                return
            }
            if (!leaderStillLeads) {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
                report(t('dialog.dissolveGroup.membershipChanged'))
                return
            }
            if (running > 0) {
                report(t('dialog.dissolveGroup.membersRunning', { n: running }))
                return
            }
            try {
                await archive(leader, null)
            } catch (error) {
                report(isGroupMembershipChangedError(error)
                    ? t('dialog.dissolveGroup.membershipChanged')
                    : t('dialog.archiveAll.failed', { n: 1, total: live.length }))
            } finally {
                void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
            }
        }
    })

    if (!api || live.length === 0) {
        return null
    }

    // Hub time, as the member line uses, so both count the same job heartbeats.
    const impact = summarizeGroupDissolve(live, api.hubClock?.now())
    const description = [
        t('dialog.dissolveGroup.description', { n: live.length, name: leaderTitle }),
        impact.working > 0 ? t('dialog.dissolveGroup.working', { n: impact.working }) : null,
        impact.waiting > 0 ? t('dialog.dissolveGroup.waiting', { n: impact.waiting }) : null,
        impact.worktree > 0 ? t('dialog.dissolveGroup.worktree', { n: impact.worktree }) : null,
    ].filter(Boolean).join(' ')

    return (
        <ConfirmDialog
            isOpen
            onClose={onClose}
            title={t('sessions.members.dissolve')}
            description={description}
            confirmLabel={t('dialog.archive.confirm')}
            confirmingLabel={t('dialog.archive.confirming')}
            onConfirm={dissolve.mutateAsync}
            isPending={dissolve.isPending}
            destructive
        />
    )
}
