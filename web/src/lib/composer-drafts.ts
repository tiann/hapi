const STORAGE_KEY = 'hapi:composer-drafts'
const MAX_DRAFTS = 50
export const DRAFT_PERSIST_DEBOUNCE_MS = 500

type DraftsMap = Record<string, string>

let cache: DraftsMap | null = null
let pendingTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
let isPageHiding = false
let lifecycleListenersInstalled = false

let revision = 0
const revisions = new Map<string, number>()
const listeners = new Set<() => void>()

export function getDraftRevision(sessionId: string): number {
    // An evicted revision must never match an older pending send.
    return revisions.get(sessionId) ?? revision
}

export function markDraftEdited(sessionId: string): void {
    revisions.delete(sessionId)
    revisions.set(sessionId, ++revision)
    if (revisions.size > MAX_DRAFTS) {
        const oldest = revisions.keys().next().value
        if (oldest !== undefined) revisions.delete(oldest)
    }
}

function getLocalStorage(): Storage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage
    } catch {
        return null
    }
}

function getLegacySessionStorage(): Storage | null {
    try {
        return typeof sessionStorage === 'undefined' ? null : sessionStorage
    } catch {
        return null
    }
}

function safeParseJson(value: string): unknown {
    try {
        return JSON.parse(value) as unknown
    } catch {
        return null
    }
}

function parseDraftsRaw(raw: string | null): DraftsMap {
    if (!raw) return {}
    const parsed = safeParseJson(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {}
    }
    const record = parsed as Record<string, unknown>
    const result: DraftsMap = {}
    for (const [key, value] of Object.entries(record)) {
        if (key.trim().length === 0) continue
        if (typeof value !== 'string') continue
        result[key] = value
    }
    return result
}

function evict(drafts: DraftsMap): void {
    const keys = Object.keys(drafts)
    if (keys.length <= MAX_DRAFTS) return
    // Remove oldest entries (first inserted) to stay under the cap
    const excess = keys.length - MAX_DRAFTS
    for (let i = 0; i < excess; i++) {
        delete drafts[keys[i]!]
    }
}

/**
 * Writes drafts to `localStorage`, gracefully degrading on `QuotaExceededError`
 * by evicting oldest entries until the payload fits (and never throwing).
 */
function writeToStorage(drafts: DraftsMap): void {
    const store = getLocalStorage()
    if (!store) return
    evict(drafts)
    try {
        store.setItem(STORAGE_KEY, JSON.stringify(drafts))
        return
    } catch {
        // Quota exceeded or blocked storage: retry with progressively fewer oldest entries.
    }
    const keys = Object.keys(drafts)
    if (keys.length <= 1) return
    let start = Math.ceil(keys.length / 2)
    while (start < keys.length) {
        const trimmed: DraftsMap = {}
        for (let i = start; i < keys.length; i++) {
            const k = keys[i]!
            trimmed[k] = drafts[k]!
        }
        try {
            store.setItem(STORAGE_KEY, JSON.stringify(trimmed))
            return
        } catch {
            start += Math.max(1, Math.ceil((keys.length - start) / 2))
        }
    }
    // Still over quota (e.g. single massive draft or storage disabled): keep in-memory cache only.
}

function notifyListeners(): void {
    for (const listener of [...listeners]) {
        try {
            listener()
        } catch {
            // Isolate listener errors
        }
    }
}

const LIFECYCLE_TEARDOWN_SYMBOL = Symbol.for('__composerDraftsLifecycleTeardown')

function ensureLifecycleListeners(): void {
    if (lifecycleListenersInstalled || typeof window === 'undefined') return
    lifecycleListenersInstalled = true

    const g = globalThis as Record<symbol, (() => void) | undefined>
    g[LIFECYCLE_TEARDOWN_SYMBOL]?.()

    const handlePageHide = () => {
        isPageHiding = true
        flushDrafts()
    }
    const handlePageShow = () => {
        isPageHiding = false
    }
    const handleVisibilityChange = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            flushDrafts()
        }
    }
    const handleStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== STORAGE_KEY) return
        if (event.storageArea && event.storageArea !== getLocalStorage()) return
        const next = parseDraftsRaw(event.newValue ?? getLocalStorage()?.getItem(STORAGE_KEY) ?? null)
        const prev = cache ?? {}
        const allKeys = new Set([...Object.keys(prev), ...Object.keys(next)])
        let changed = false
        for (const key of allKeys) {
            if (prev[key] !== next[key]) {
                markDraftEdited(key)
                changed = true
            }
        }
        cache = next
        if (changed) {
            notifyListeners()
        }
    }

    window.addEventListener('pagehide', handlePageHide)
    window.addEventListener('pageshow', handlePageShow)
    window.addEventListener('storage', handleStorage)
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    g[LIFECYCLE_TEARDOWN_SYMBOL] = () => {
        if (pendingTimer !== null) {
            clearTimeout(pendingTimer)
            pendingTimer = null
        }
        dirty = false
        window.removeEventListener('pagehide', handlePageHide)
        window.removeEventListener('pageshow', handlePageShow)
        window.removeEventListener('storage', handleStorage)
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', handleVisibilityChange)
        }
        lifecycleListenersInstalled = false
    }
}

function hydrate(): DraftsMap {
    ensureLifecycleListeners()
    if (cache) return cache
    if (typeof window === 'undefined') {
        cache = {}
        return cache
    }
    const result: DraftsMap = {}
    const localStore = getLocalStorage()
    const legacyStore = getLegacySessionStorage()

    try {
        const localDrafts = parseDraftsRaw(localStore?.getItem(STORAGE_KEY) ?? null)
        for (const [key, value] of Object.entries(localDrafts)) {
            result[key] = value
            markDraftEdited(key)
        }
    } catch {
        // Ignore storage read errors
    }

    // One-time backward-compatible migration of legacy sessionStorage drafts.
    try {
        const legacyRaw = legacyStore?.getItem(STORAGE_KEY) ?? null
        if (legacyRaw !== null) {
            const legacyDrafts = parseDraftsRaw(legacyRaw)
            let migratedAny = false
            for (const [key, value] of Object.entries(legacyDrafts)) {
                if (!(key in result)) {
                    result[key] = value
                    markDraftEdited(key)
                    migratedAny = true
                }
            }
            if (migratedAny) {
                writeToStorage(result)
            }
            legacyStore?.removeItem(STORAGE_KEY)
        }
    } catch {
        // Ignore legacy migration errors
    }

    cache = result
    return cache
}

function shouldFlushImmediately(): boolean {
    if (isPageHiding) return true
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return true
    }
    return false
}

/**
 * Immediately flushes any pending debounced draft write to `localStorage`.
 * Called automatically on `pagehide` and `visibilitychange:hidden`.
 */
export function flushDrafts(): void {
    if (pendingTimer !== null) {
        clearTimeout(pendingTimer)
        pendingTimer = null
    }
    if (!dirty || !cache) return
    dirty = false
    if (typeof window === 'undefined') return
    writeToStorage(cache)
}

function schedulePersist(): void {
    if (typeof window === 'undefined') return
    dirty = true
    if (shouldFlushImmediately()) {
        flushDrafts()
        return
    }
    if (pendingTimer !== null) {
        clearTimeout(pendingTimer)
    }
    pendingTimer = setTimeout(() => {
        pendingTimer = null
        flushDrafts()
    }, DRAFT_PERSIST_DEBOUNCE_MS)
}

/** Subscribe to cross-tab draft changes propagated via the `storage` event. */
export function subscribeDrafts(listener: () => void): () => void {
    ensureLifecycleListeners()
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

export function getDraft(sessionId: string): string {
    const drafts = hydrate()
    return drafts[sessionId] ?? ''
}

export function saveDraft(sessionId: string, text: string): void {
    markDraftEdited(sessionId)
    const trimmed = text.trim()
    const drafts = hydrate()
    if (!trimmed) {
        delete drafts[sessionId]
    } else {
        // Delete before re-inserting to refresh Object.keys() order for eviction
        delete drafts[sessionId]
        drafts[sessionId] = text
    }
    evict(drafts)
    schedulePersist()
}

export function clearDraft(sessionId: string): void {
    markDraftEdited(sessionId)
    const drafts = hydrate()
    delete drafts[sessionId]
    schedulePersist()
}
