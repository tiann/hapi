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
 * Entries outlive a page reload, so a cancel followed by closing the tab still takes effect. They
 * are shared by every tab of this browser, one key in local storage each: a tab that writes one
 * entry touches no other, so two tabs cancelling two sends keep both, and each hears what the
 * other adds or settles.
 */
/** How an earlier version kept the entries: one list. Read once by a newer page, then let go. */
const LEGACY_KEY = 'hapi:aborted-sends:v1'
const ENTRY_KEY_PREFIX = 'hapi:aborted-send:v2:'
export const ABORTED_SEND_MAX_AGE_MS = 10 * 60_000

/**
 * `again`: the message had been sent before — a retry, or a send replayed after a reload — so one
 * more request of it may be on its way to the hub, or already there and not yet a row (the hub
 * translates a prompt before it takes it as the same message). The hub's answer for one row of it
 * is then not the end: the entry stays until the hub says the message will not be had, or it
 * expires, and a row of it that turns up meanwhile is cancelled.
 * `word`: what the hub has said of it. `cancelled` and `taken` were told to the user, so that what
 * goes on is not told again as news; `accepted` is a cancel the hub took of a message it has no
 * row of, which is its word that the cancel stands, and nothing to tell of. An entry the hub has
 * answered for is not reported as never confirmed when it expires.
 */
export type AbortedSendWord = 'cancelled' | 'taken' | 'accepted'
export type AbortedSend = { sessionId: string; localId: string; at: number; again?: true; word?: AbortedSendWord; neverLeft?: true }

let cache: Map<string, AbortedSend> | null = null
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
    // One that never left the device is not a cancel that went unconfirmed: it is let go without a word.
    const taken = expiredEntries.filter((entry) => entry.sessionId === sessionId && entry.neverLeft !== true)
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

/** The key of one entry in storage: of its session and local id, whatever is in either. */
function entryKey(sessionId: string, localId: string): string {
    return ENTRY_KEY_PREFIX + JSON.stringify([sessionId, localId])
}

function key(sessionId: string, localId: string): string {
    return `${sessionId}\u0000${localId}`
}

function expired(entry: AbortedSend, now: number): boolean {
    return now - entry.at > ABORTED_SEND_MAX_AGE_MS
}

/**
 * What an earlier version of the page left as one list becomes one entry each, and the list goes.
 * Only what is not here yet is written, and nothing is done if the storage will not answer.
 */
function takeOverLegacy(store: Storage): void {
    let legacy: string | null = null
    try {
        legacy = store.getItem(LEGACY_KEY)
    } catch {
        return
    }
    if (legacy === null) return
    try {
        const stored: unknown = JSON.parse(legacy)
        if (Array.isArray(stored)) {
            for (const entry of stored) {
                if (!isEntry(entry)) continue
                const storageKey = entryKey(entry.sessionId, entry.localId)
                if (store.getItem(storageKey) === null) store.setItem(storageKey, JSON.stringify(entry))
            }
        }
        store.removeItem(LEGACY_KEY)
    } catch {
        // Blocked: what is there stays as it is, and is read again by the next page.
    }
}

function load(): Map<string, AbortedSend> {
    if (cache) return cache
    cache = new Map()
    const store = storage()
    if (!store) return cache
    takeOverLegacy(store)
    for (let at = 0; at < store.length; at++) {
        const storageKey = store.key(at)
        if (!storageKey?.startsWith(ENTRY_KEY_PREFIX)) continue
        try {
            const entry: unknown = JSON.parse(store.getItem(storageKey) ?? 'null')
            if (isEntry(entry)) cache.set(key(entry.sessionId, entry.localId), entry)
        } catch {
            // Not one of these as it is written now: left alone.
        }
    }
    return cache
}

/** Writes one entry, here and in storage. To be called once it is in the map, by the one adding it. */
function put(entry: AbortedSend): void {
    try {
        storage()?.setItem(entryKey(entry.sessionId, entry.localId), JSON.stringify(entry))
    } catch {
        // Full or blocked storage: the entry still works for this page.
    }
}

/** Takes one entry out, here and in storage. Said whether there was one. */
function drop(sessionId: string, localId: string): boolean {
    if (!load().delete(key(sessionId, localId))) return false
    try {
        storage()?.removeItem(entryKey(sessionId, localId))
    } catch {
        // Nothing more to do about it here.
    }
    return true
}

/** Takes out the entries too old to matter, and keeps them for their sessions' reconcilers to hear of. */
function pruneExpired(entries: Map<string, AbortedSend>, now: number): number {
    const gone: AbortedSend[] = []
    for (const [id, entry] of entries) {
        if (!expired(entry, now)) continue
        entries.delete(id)
        gone.push(entry)
        try {
            storage()?.removeItem(entryKey(entry.sessionId, entry.localId))
        } catch {
            // It is out of the way here; storage drops nothing for it.
        }
    }
    if (gone.length > 0) dropAsExpired(gone)
    return gone.length
}

/**
 * `neverLeft`: the send was typed behind another and dropped before it was posted — nothing of it ever
 * left this device, and there is nothing for the hub to say of it. It is remembered all the same, and
 * only for other tabs: a tab duplicated while it waited has a copy of it in its own outbox, and a page
 * there must not send it. Nothing is asked about it, and it is not told of.
 */
type NeverLeft = { neverLeft?: true }

/**
 * Another tab added, changed or settled an entry. What this page had is not what is there now: it
 * is read again, and the views are told.
 */
function heardFromAnotherTab(event: StorageEvent): void {
    if (event.key !== null && !event.key.startsWith(ENTRY_KEY_PREFIX) && event.key !== LEGACY_KEY) return
    cache = null
    sessionsSnapshot = null
    changed()
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', heardFromAnotherTab)
}

/**
 * Remember a send cancelled in flight. Saying it again for the same send only refreshes its time,
 * and what it already knows of it. `again`: the message was sent before (see AbortedSend).
 */
export function markSendAborted(sessionId: string, localId: string, options: { again?: true } & NeverLeft = {}): void {
    const now = Date.now()
    const entries = load()
    const gone = pruneExpired(entries, now)
    const id = key(sessionId, localId)
    const known = entries.get(id)
    const entry: AbortedSend = {
        sessionId,
        localId,
        at: now,
        ...(options.again === true || known?.again === true ? { again: true as const } : {}),
        ...(known?.word ? { word: known.word } : {}),
        ...(options.neverLeft === true || known?.neverLeft === true ? { neverLeft: true as const } : {}),
    }
    entries.set(id, entry)
    put(entry)
    // Rows follow the remembered set: adding an entry hides its rows, and so does an entry leaving.
    // Told once the entry is written (see `changed`).
    if (!known || gone > 0) changed()
}

/** Moved when the hub says its first word of a send: the row actions read whether it has said anything. */
let wordVersion = 0
const wordListeners = new Set<() => void>()

export function subscribeAbortedSendWords(listener: () => void): () => void {
    wordListeners.add(listener)
    return () => {
        wordListeners.delete(listener)
    }
}

export function getAbortedSendWordsVersion(): number {
    return wordVersion
}

/**
 * The hub answered for a send that is still remembered. `cancelled` and `taken`: the user was told
 * how it went. `accepted`: the hub took the cancel of a message it has no row of. Kept with the
 * entry. Nothing a view of the remembered set reads changes, so its listeners are not told: the
 * reconciler acts on those, and to be told here would start it asking all over again. Whether the hub
 * has said anything of a send does decide if a copy kept for an edit of it may be sent again
 * (`abortedSendIsUnsettled`, `sendIsAwaitingCancel`), so the first word of a send moves a version of
 * its own, for the row actions to hear (`subscribeAbortedSendWords`).
 */
export function noteAbortedSendWord(sessionId: string, localId: string, word: AbortedSendWord): void {
    const entries = load()
    const entry = entries.get(key(sessionId, localId))
    if (!entry || entry.word === word) return
    const firstWord = entry.word === undefined
    const noted: AbortedSend = { ...entry, word }
    entries.set(key(sessionId, localId), noted)
    put(noted)
    if (firstWord) {
        wordVersion += 1
        for (const listener of [...wordListeners]) listener()
    }
}

/**
 * Whether a send is remembered as cancelled in flight for this session, and not too old to matter.
 * Reads only: it runs while a view renders.
 */
export function isSendAborted(sessionId: string, localId: string | null | undefined): boolean {
    if (!localId) return false
    const entry = load().get(key(sessionId, localId))
    return entry !== undefined && !expired(entry, Date.now())
}

/**
 * Whether a send is remembered as cancelled in flight and the hub has said nothing of it yet. A copy
 * kept for an edit of it is not to be sent again until then (useSendMessage's sendIsAwaitingCancel).
 */
export function abortedSendIsUnsettled(sessionId: string, localId: string): boolean {
    const entry = load().get(key(sessionId, localId))
    return entry !== undefined && !expired(entry, Date.now()) && entry.word === undefined
}

/** Its fate is settled (cancelled on the hub, or taken by the agent): stop hiding its rows. */
export function forgetSendAborted(sessionId: string, localId: string): void {
    if (drop(sessionId, localId)) changed()
}

/** Drops the entries too old to matter any more, and says so when it dropped any. */
export function pruneAbortedSends(): void {
    if (pruneExpired(load(), Date.now()) > 0) changed()
}

/** The sends cancelled in flight for this session that are still awaiting their fate. Expired
 *  entries are dropped on the way. */
export function listAbortedSends(sessionId: string): AbortedSend[] {
    pruneAbortedSends()
    return [...load().values()].filter((entry) => entry.sessionId === sessionId).map((entry) => ({ ...entry }))
}

/**
 * Every send still awaiting its fate, whatever its session, and not too old to matter. Reads only:
 * it runs at the moment the page is going away (AbortedSendReconciler), with no time to spare for
 * pruning or for telling the views.
 */
export function listUnsettledAbortedSends(): AbortedSend[] {
    const now = Date.now()
    // One that never left the device is not told of: the hub has nothing to keep out.
    return [...load().values()].filter((entry) => !expired(entry, now) && entry.neverLeft !== true).map((entry) => ({ ...entry }))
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
        // One that never left the device is remembered for other tabs alone: no reconciler is kept for it.
        sessionsSnapshot = { version, sessions: [...new Set([...load().values()].filter((entry) => !expired(entry, now) && entry.neverLeft !== true).map((entry) => entry.sessionId))] }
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
    cache = new Map()
    expiredEntries = []
    try {
        const store = storage()
        if (store) {
            const stale: string[] = []
            for (let at = 0; at < store.length; at++) {
                const storageKey = store.key(at)
                if (storageKey?.startsWith(ENTRY_KEY_PREFIX) || storageKey === LEGACY_KEY) stale.push(storageKey)
            }
            for (const storageKey of stale) store.removeItem(storageKey)
        }
    } catch {
        // Nothing to clear.
    }
    changed()
    listeners.clear()
}
