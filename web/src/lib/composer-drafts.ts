import { getComposerDraftScope, scopedDraftKey } from './composerDraftScope'

const STORAGE_KEY = 'hapi:composer-drafts'
const MAX_DRAFTS = 50

type DraftsMap = Record<string, string>

let cache: DraftsMap | null = null
let cachedScope = ''

let revision = 0
const revisions = new Map<string, number>()

/** One scope's drafts are a separate map; an identity switch never reads another map. */
function ensureScope(): void {
    const scope = getComposerDraftScope()
    if (cache && cachedScope === scope) return
    cachedScope = scope
    cache = null
    // Pending sends belong to the identity that started them. Dropping the
    // revisions on a scope change keeps them from matching a new account's send.
    revisions.clear()
}

export function getDraftRevision(sessionId: string): number {
    ensureScope()
    // An evicted revision must never match an older pending send.
    return revisions.get(scopedDraftKey(sessionId)) ?? revision
}

export function markDraftEdited(sessionId: string): void {
    ensureScope()
    const key = scopedDraftKey(sessionId)
    revisions.delete(key)
    revisions.set(key, ++revision)
    if (revisions.size > MAX_DRAFTS) {
        const oldest = revisions.keys().next().value
        if (oldest !== undefined) revisions.delete(oldest)
    }
}

function safeParseJson(value: string): unknown {
    try {
        return JSON.parse(value) as unknown
    } catch {
        return null
    }
}

function hydrate(): DraftsMap {
    ensureScope()
    if (cache) return cache
    if (typeof window === 'undefined') {
        cache = {}
        return cache
    }
    try {
        const raw = sessionStorage.getItem(STORAGE_KEY)
        if (!raw) {
            cache = {}
            return cache
        }
        const parsed = safeParseJson(raw)
        if (!parsed || typeof parsed !== 'object') {
            cache = {}
            return cache
        }
        const record = parsed as Record<string, unknown>
        const result: DraftsMap = {}
        for (const [key, value] of Object.entries(record)) {
            if (key.trim().length === 0) continue
            if (typeof value !== 'string') continue
            result[key] = value
            revisions.set(key, ++revision)
        }
        cache = result
        return cache
    } catch {
        cache = {}
        return cache
    }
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

function persist(): void {
    if (typeof window === 'undefined') return
    try {
        const drafts = hydrate()
        evict(drafts)
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(drafts))
    } catch {
        // Ignore storage errors
    }
}

export function getDraft(sessionId: string): string {
    const drafts = hydrate()
    return drafts[scopedDraftKey(sessionId)] ?? ''
}

export function saveDraft(sessionId: string, text: string, scope = getComposerDraftScope()): void {
    if (scope === getComposerDraftScope()) {
        markDraftEdited(sessionId)
    }
    const trimmed = text.trim()
    const drafts = hydrate()
    const key = scopedDraftKey(sessionId, scope)
    if (!trimmed) {
        delete drafts[key]
    } else {
        // Delete before re-inserting to refresh Object.keys() order for eviction
        delete drafts[key]
        drafts[key] = text
    }
    persist()
}

export function clearDraft(sessionId: string): void {
    markDraftEdited(sessionId)
    const drafts = hydrate()
    delete drafts[scopedDraftKey(sessionId)]
    persist()
}
