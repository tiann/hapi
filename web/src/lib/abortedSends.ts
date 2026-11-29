/**
 * Sends the user cancelled while their POST was still on the wire.
 *
 * Cancelling a row the hub has already echoed is one DELETE. Cancelling one that is still in
 * flight can only stop the request on this device: the hub may already be holding the bytes and
 * insert the row a moment later, and the echo then shows a message the user has already cancelled.
 * Such a send is remembered here until its fate is known:
 *
 *  - while it is remembered, the thread's waiting bubble and the queue panel leave its rows out;
 *  - when the hub's row turns up (still waiting for the agent) it is cancelled for real, and when
 *    it turns up already taken it is a sent message like any other (see useAbortedSendReconciler);
 *  - an entry that nothing resolved is dropped after ABORTED_SEND_MAX_AGE_MS.
 *
 * Whoever settles them (useAbortedSendReconciler) is mounted for every session that has one, with
 * the app (AbortedSendReconciler), so leaving a chat does not leave its cancelled send unwatched.
 *
 * Entries outlive a page reload, so a cancel followed by closing the tab still takes effect.
 */
const STORAGE_KEY = 'hapi:aborted-sends:v1'
export const ABORTED_SEND_MAX_AGE_MS = 10 * 60_000

/**
 * `again`: the message had been sent before — a retry, or a send replayed after a reload — so one
 * more request of it may be on its way to the hub, or already there and not yet a row (the hub
 * translates a prompt before it takes it as the same message). The hub's answer for one row of it
 * is then not the end: the entry stays until the hub says the message will not be had, or it
 * expires, and a row of it that turns up meanwhile is cancelled.
 * `word`: what the user was told of it, so that what goes on is not told again as news, and an
 * entry that was told is not reported as never confirmed when it expires.
 */
export type AbortedSendWord = 'cancelled' | 'taken'
export type AbortedSend = { sessionId: string; localId: string; at: number; again?: true; word?: AbortedSendWord }

let cache: AbortedSend[] | null = null
/**
 * Entries dropped as too old, until the reconciler of each one's session has heard of it: one that
 * expires without the hub ever answering for it leaves the user with a cancel that was never
 * confirmed, and they are told so (useAbortedSendReconciler).
 */
let expiredEntries: AbortedSend[] = []
const EXPIRED_KEEP = 50

function dropAsExpired(entries: AbortedSend[]): void {
    expiredEntries.push(...entries)
    if (expiredEntries.length > EXPIRED_KEEP) expiredEntries = expiredEntries.slice(-EXPIRED_KEEP)
}

/** The entries of this session dropped as too old since this was last asked, oldest first. */
export function takeExpiredAbortedSends(sessionId: string): AbortedSend[] {
    const taken = expiredEntries.filter((entry) => entry.sessionId === sessionId)
    expiredEntries = expiredEntries.filter((entry) => entry.sessionId !== sessionId)
    return taken.map((entry) => ({ ...entry }))
}
/** Moved whenever the remembered set changes in a way a view can see; views subscribe to it. */
let version = 0
const listeners = new Set<() => void>()

/**
 * Tells the views that the remembered set changed. Called only once the new set is written: a
 * listener reads the ledger at once (the reconciler lists the entries and settles what it can), so
 * told before the write it would read the old set, settle the same entry again, and be told again.
 */
function changed(): void {
    version += 1
    for (const listener of [...listeners]) listener()
}

function isEntry(value: unknown): value is AbortedSend {
    if (!value || typeof value !== 'object') return false
    const entry = value as Partial<AbortedSend>
    return typeof entry.sessionId === 'string'
        && typeof entry.localId === 'string'
        && typeof entry.at === 'number'
        && Number.isFinite(entry.at)
}

function storage(): Storage | null {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage
    } catch {
        // Storage can throw as a whole (blocked third-party context).
        return null
    }
}

function load(): AbortedSend[] {
    if (cache) return cache
    let stored: unknown = null
    try {
        stored = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '[]')
    } catch {
        stored = null
    }
    cache = Array.isArray(stored) ? stored.filter(isEntry) : []
    return cache
}

function write(entries: AbortedSend[]): void {
    cache = entries
    try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify(entries))
    } catch {
        // Full or blocked storage: the entries still work for this page.
    }
}

function key(sessionId: string, localId: string): string {
    return `${sessionId}\u0000${localId}`
}

function expired(entry: AbortedSend, now: number): boolean {
    return now - entry.at > ABORTED_SEND_MAX_AGE_MS
}

/**
 * Remember a send cancelled in flight. Saying it again for the same send only refreshes its time,
 * and what it already knows of it. `again`: the message was sent before (see AbortedSend).
 */
export function markSendAborted(sessionId: string, localId: string, options: { again?: true } = {}): void {
    const now = Date.now()
    const before = load()
    const entries = before.filter((entry) => !expired(entry, now))
    if (entries.length !== before.length) dropAsExpired(before.filter((entry) => expired(entry, now)))
    const id = key(sessionId, localId)
    const index = entries.findIndex((entry) => key(entry.sessionId, entry.localId) === id)
    const known = index === -1 ? undefined : entries[index]
    const entry: AbortedSend = {
        sessionId,
        localId,
        at: now,
        ...(options.again === true || known?.again === true ? { again: true as const } : {}),
        ...(known?.word ? { word: known.word } : {}),
    }
    if (index === -1) entries.push(entry)
    else entries[index] = entry
    write(entries)
    // Rows follow the remembered set: adding an entry hides its rows, and so does an entry leaving.
    // Told once the ledger is written (see `changed`).
    if (index === -1 || entries.length !== before.length) changed()
}

/**
 * Whether a send is remembered as cancelled in flight for this session, and not too old to matter.
 * Reads only: it runs while a view renders.
 */
export function isSendAborted(sessionId: string, localId: string | null | undefined): boolean {
    if (!localId) return false
    const id = key(sessionId, localId)
    const now = Date.now()
    return load().some((entry) => key(entry.sessionId, entry.localId) === id && !expired(entry, now))
}

/**
 * The hub answered for a row of a send that was sent again, and the user was told how. Kept with the
 * entry, which goes on watching. Nothing a view reads changes, so nobody is told.
 */
export function noteAbortedSendWord(sessionId: string, localId: string, word: AbortedSendWord): void {
    const id = key(sessionId, localId)
    const entries = load()
    const index = entries.findIndex((entry) => key(entry.sessionId, entry.localId) === id)
    if (index === -1 || entries[index].word === word) return
    write(entries.map((entry, at) => (at === index ? { ...entry, word } : entry)))
}

/** Its fate is settled (cancelled on the hub, or taken by the agent): stop hiding its rows. */
export function forgetSendAborted(sessionId: string, localId: string): void {
    const id = key(sessionId, localId)
    const before = load()
    const kept = before.filter((entry) => key(entry.sessionId, entry.localId) !== id)
    if (kept.length === before.length) return
    write(kept)
    changed()
}

/** Drops the entries too old to matter any more, and says so when it dropped any. */
export function pruneAbortedSends(): void {
    const now = Date.now()
    const before = load()
    const kept = before.filter((entry) => !expired(entry, now))
    if (kept.length === before.length) return
    dropAsExpired(before.filter((entry) => expired(entry, now)))
    write(kept)
    changed()
}

/** The sends cancelled in flight for this session that are still awaiting their fate. Expired
 *  entries are dropped on the way. */
export function listAbortedSends(sessionId: string): AbortedSend[] {
    pruneAbortedSends()
    return load().filter((entry) => entry.sessionId === sessionId).map((entry) => ({ ...entry }))
}

/**
 * Every send still awaiting its fate, whatever its session, and not too old to matter. Reads only:
 * it runs at the moment the page is going away (AbortedSendReconciler), with no time to spare for
 * pruning or for telling the views.
 */
export function listUnsettledAbortedSends(): AbortedSend[] {
    const now = Date.now()
    return load().filter((entry) => !expired(entry, now)).map((entry) => ({ ...entry }))
}

let sessionsSnapshot: { version: number; sessions: string[] } | null = null

/**
 * For `useSyncExternalStore`: the sessions that have a send to settle, as an array that stays the
 * same until the ledger changes. Reads only, so it may run while a view renders (it does not drop
 * expired entries; `pruneAbortedSends` does).
 */
export function getAbortedSendSessions(): string[] {
    if (!sessionsSnapshot || sessionsSnapshot.version !== version) {
        const now = Date.now()
        sessionsSnapshot = { version, sessions: [...new Set(load().filter((entry) => !expired(entry, now)).map((entry) => entry.sessionId))] }
    }
    return sessionsSnapshot.sessions
}

export function subscribeAbortedSends(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

export function getAbortedSendsVersion(): number {
    return version
}

/** Test seam: the page is reloaded, so the next read comes back from storage. */
export function reloadAbortedSendsForTests(): void {
    cache = null
    expiredEntries = []
    sessionsSnapshot = null
    listeners.clear()
}

/** Test seam: forget every entry, in memory and in storage. */
export function resetAbortedSends(): void {
    cache = []
    expiredEntries = []
    try {
        storage()?.removeItem(STORAGE_KEY)
    } catch {
        // Nothing to clear.
    }
    changed()
    listeners.clear()
}
