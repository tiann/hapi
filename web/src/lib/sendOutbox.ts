import type { SendMessageInput } from '@/hooks/mutations/useSendMessage'

/**
 * Sends that left the composer and are not the hub's yet.
 *
 * A message is accepted the moment it is sent: its row goes up and the composer is free for the
 * next one. Until the hub has answered its request, this device is the only one holding it, and a
 * second message typed behind a slow first one has not even left. A reload — or a phone discarding
 * the tab — used to lose such a message: its text was in neither the composer nor the hub, and the
 * row the page restored was dropped as one the hub did not know.
 *
 * So a send is written here when it leaves the composer, and stays until its fate is this page's
 * no longer:
 *
 *  - the hub answered: the entry goes, the message is the hub's;
 *  - the request failed and the row stayed in the thread as a failed bubble: the entry stays,
 *    marked with the reason, and the bubble is brought back by a reload;
 *  - the text went back into the composer, the user cancelled the send, or dropped the failed
 *    row: the entry goes.
 *
 * A page mounted for the session finds what is still here and deals with it (see
 * `recoverSends` in useSendMessage): what was on its way goes out again under its own local id,
 * which the hub takes as the same message — unless its request had left this page before, when the
 * hub is asked first what became of it; what had failed comes back as a failed row.
 *
 * Kept for the tab, as the message window is: a reload finds it, another tab does not. At most
 * SEND_OUTBOX_CAPACITY are kept. One more is not carried by dropping the oldest — that may be a
 * message the user has no other copy of: a send is refused before it leaves the composer instead
 * (see useSendMessage), which keeps it.
 */
const STORAGE_KEY = 'hapi:send-outbox:v1'
/** How many sends one page keeps here at most. */
export const SEND_OUTBOX_CAPACITY = 50

export type OutboxedSend = {
    input: SendMessageInput
    /** Why the request failed, once it did; null while the send is on its way. */
    failed: string | null
    /**
     * When its request left this page, once it did: what became of that request is then not this
     * page's to know, and a page that comes after a reload asks the hub before sending it again.
     */
    attemptedAt?: number
    /**
     * This is a copy kept for an edit of a send stopped on the wire, made under a new id since the hub
     * was told of a cancel for the old one. The old id: the message whose text this carries. Should that
     * message turn out to have gone out after all, the copy goes (useSendMessage's dropKeptCopiesOf).
     */
    keptFrom?: string
}

let cache: OutboxedSend[] | null = null

function storage(): Storage | null {
    try {
        return typeof sessionStorage === 'undefined' ? null : sessionStorage
    } catch {
        return null
    }
}

function load(): OutboxedSend[] {
    if (cache) return cache
    let stored: unknown = null
    try {
        stored = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '[]')
    } catch {
        stored = null
    }
    cache = Array.isArray(stored)
        ? stored.filter((entry): entry is OutboxedSend => Boolean(
            entry && typeof entry === 'object'
            && typeof (entry as OutboxedSend).input?.localId === 'string'
            && typeof (entry as OutboxedSend).input?.sessionId === 'string'
            && typeof (entry as OutboxedSend).input?.text === 'string'
            && ((entry as OutboxedSend).failed === null || typeof (entry as OutboxedSend).failed === 'string')
        ))
        : []
    return cache
}

const listeners = new Set<() => void>()

function write(entries: OutboxedSend[]): void {
    cache = entries
    try {
        storage()?.setItem(STORAGE_KEY, JSON.stringify(entries))
    } catch {
        // Full or blocked storage: the entry works for this page only.
    }
    for (const listener of [...listeners]) listener()
}

/** Told whenever an entry is added or goes: whether the page is full may have changed. */
export function subscribeSendOutbox(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/**
 * A send left the composer: it is the hub's once its request is answered, and this page's until then.
 * Nothing is dropped to make room for it; a full outbox refuses the send before this (see
 * `outboxIsFull`), so that no message is lost by being the oldest.
 */
export function rememberSend(input: SendMessageInput, kept?: { keptFrom: string }): void {
    const entries = load()
    const before = entries.find((entry) => entry.input.sessionId === input.sessionId && entry.input.localId === input.localId)
    // Sent again — a retry, or a send found in the outbox — the request of its earlier attempt may have
    // reached the hub. That is still so while it waits for the wire here: a page that comes meanwhile
    // asks the hub about it before sending it again (see `attemptedAt`).
    const attemptedAt = before?.attemptedAt
    const again: OutboxedSend = {
        input, failed: null,
        ...(attemptedAt === undefined ? {} : { attemptedAt }),
        ...(kept?.keptFrom ?? before?.keptFrom ? { keptFrom: kept?.keptFrom ?? before?.keptFrom } : {}),
    }
    if (before) {
        // Where it was. It is the same send, sent again: what was typed after it is still after it, and a
        // page that comes while it is on its way again finds the two in the order they were sent in.
        entries[entries.indexOf(before)] = again
    } else {
        entries.push(again)
    }
    write(entries)
}

/** The copies kept for an edit of the message sent under this local id. */
export function keptCopiesOf(sessionId: string, localId: string): OutboxedSend[] {
    return load().filter((entry) => entry.input.sessionId === sessionId && entry.keptFrom === localId).map((entry) => ({ ...entry, input: { ...entry.input } }))
}

/** Whether this page carries as many sends as it keeps: another is refused, not an older one dropped. */
export function outboxIsFull(): boolean {
    return load().length >= SEND_OUTBOX_CAPACITY
}

/** The send's request is leaving this page: a page that comes after a reload will not know what it came to. */
export function markSendAttempted(sessionId: string, localId: string): void {
    const entry = load().find((item) => item.input.sessionId === sessionId && item.input.localId === localId)
    if (!entry) return
    entry.attemptedAt = Date.now()
    write(load())
}

/** Its request failed and the row stayed in the thread: it must come back as that failed row. */
export function markSendFailed(sessionId: string, localId: string, reason: string): void {
    const entries = load()
    const entry = entries.find((item) => item.input.sessionId === sessionId && item.input.localId === localId)
    if (!entry) return
    entry.failed = reason
    write(entries)
}

/** Its fate is no longer this page's to carry: the hub has it, the composer has it, or it is dropped. */
export function forgetSend(sessionId: string, localId: string): void {
    const entries = load()
    const kept = entries.filter((entry) => !(entry.input.sessionId === sessionId && entry.input.localId === localId))
    if (kept.length === entries.length) return
    write(kept)
}

/** What this session still has here, oldest first. */
export function listSends(sessionId: string): OutboxedSend[] {
    return load().filter((entry) => entry.input.sessionId === sessionId).map((entry) => ({ ...entry, input: { ...entry.input } }))
}

/** Test seam: the page is reloaded, so the next read comes back from storage. */
export function reloadSendOutboxForTests(): void {
    cache = null
}

/** Test seam: nothing is waiting. */
export function resetSendOutbox(): void {
    write([])
}
