import { afterEach, describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import type { SyncEvent } from '@hapi/protocol/types'
import { SessionBlockedAckSchema } from '@hapi/protocol/schemas'
import { Store } from '../store'
import { ACK_KEYS_RETENTION_LIMIT } from '../store/sessions'
import { SyncEngine } from './syncEngine'
import { RpcRegistry } from '../socket/rpcRegistry'
import { createCodexDesktopRoutes } from '../web/routes/codexDesktop'
import type { WebAppEnv } from '../web/middleware/auth'
import type { EventPublisher } from './eventPublisher'
import {
    BlockedAckMissingKeyError,
    BlockedAckStaleProjectionError,
    isClippedDisplayNotifyNote,
    isCompatibleNotifyFooterEvolution,
    notifyFooterAckBindingKey,
    notifyFooterSourceKey,
    SessionCache,
    notifyFooterOccurrenceAckKey
} from './sessionCache'
import { clampNotifyNote, NOTIFY_NOTE_MAX_CHARS } from '@hapi/protocol'
import { deriveNotifyStateFromMessages } from './workGraphNotifyIngest'

// stop() before any store GC/close so SyncEngine's 5s inactivity tick
// cannot throw "Cannot use a closed database" between tests (#2970).
const liveEngines: Array<{ stop(): void }> = []
afterEach(() => {
    for (const engine of liveEngines.splice(0)) engine.stop()
})

function makeCache(): { cache: SessionCache; store: Store } {
    const store = new Store(':memory:')
    const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
    return { cache, store }
}

function seedBlocked(cache: SessionCache, tag: string): string {
    const session = cache.getOrCreateSession(
        tag,
        { path: '/tmp/project', host: 'localhost' },
        null,
        'default'
    )
    cache.markSessionActive(session.id)
    cache.setSessionLastNotify(session.id, { status: 'blocked', at: Date.now(), note: 'needs creds' })
    expect(cache.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    return session.id
}

describe('isCompatibleNotifyFooterEvolution', () => {
    it('treats exact status+note as the same occurrence', () => {
        expect(isCompatibleNotifyFooterEvolution(
            { status: 'blocked', note: 'Waiting on acme/app#42' },
            { status: 'blocked', note: 'Waiting on acme/app#42' }
        )).toBe(true)
    })

    it('treats a same-at note that gains a summary line as a replacement', () => {
        // Bot Major: prefix+\n must not inherit notify:<at> after auto-clear.
        expect(isCompatibleNotifyFooterEvolution(
            { status: 'blocked', note: 'Waiting on acme/app#42' },
            {
                status: 'blocked',
                note: 'Waiting on acme/app#42\nProduction approval still needed'
            }
        )).toBe(false)
    })

    it('requires sourceKey agreement when display notes are clipped', () => {
        const longUrl = `https://github.com/acme/app/pull/42?${'x'.repeat(NOTIFY_NOTE_MAX_CHARS)}`
        const clipped = clampNotifyNote(longUrl)
        expect(isClippedDisplayNotifyNote(clipped)).toBe(true)
        expect(isCompatibleNotifyFooterEvolution(
            { status: 'blocked', note: clipped },
            { status: 'blocked', note: clipped },
            notifyFooterSourceKey({ action: longUrl }),
            notifyFooterSourceKey({
                action: longUrl,
                summary: 'Production approval still needed'
            })
        )).toBe(false)
        expect(isCompatibleNotifyFooterEvolution(
            { status: 'blocked', note: clipped },
            { status: 'blocked', note: clipped },
            notifyFooterSourceKey({ action: longUrl }),
            notifyFooterSourceKey({ action: longUrl })
        )).toBe(true)
    })

    it('preserves dismissal when action-only note upgrades to joined display of the same footer', () => {
        // Bot Minor: pre-upgrade keyed dismissals stored action alone; post-upgrade
        // re-ingest joins action+summary. Same original footer → keep notify:<at>.
        const sourceKey = notifyFooterSourceKey({
            action: 'Waiting on acme/app#42',
            summary: 'Need prod creds'
        })
        expect(isCompatibleNotifyFooterEvolution(
            { status: 'blocked', note: 'Waiting on acme/app#42' },
            {
                status: 'blocked',
                note: 'Waiting on acme/app#42\nNeed prod creds'
            },
            sourceKey,
            sourceKey
        )).toBe(true)
        // Distinct summary (real replacement) still drops the ack.
        expect(isCompatibleNotifyFooterEvolution(
            { status: 'blocked', note: 'Waiting on acme/app#42' },
            {
                status: 'blocked',
                note: 'Waiting on acme/app#42\nProduction approval still needed'
            },
            notifyFooterSourceKey({ action: 'Waiting on acme/app#42' }),
            notifyFooterSourceKey({
                action: 'Waiting on acme/app#42',
                summary: 'Production approval still needed'
            })
        )).toBe(false)
    })
})

describe('same-at notify footer replacement drops timestamp ack', () => {
    it('drops notify:<at> when a joined note replaces an exact cleared note', () => {
        const { cache, store } = makeCache()
        const at = 1_700_000_000_000
        const session = cache.getOrCreateSession(
            'notify-ack-prefix-replace',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved: github closed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toEqual([`notify:${at}`])

        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42\nProduction approval still needed'
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
    })

    it('keeps notify:<at> on an exact same-note re-ingest', () => {
        const { cache, store } = makeCache()
        const at = 1_700_000_000_100
        const session = cache.getOrCreateSession(
            'notify-ack-exact-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )

        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toContain(`notify:${at}`)
    })

    it('drops notify:<at> after restart when a same-note replacement lacks the cleared summary (#2967)', () => {
        // Bot Major: legacy action-only projection + recovered summary clears;
        // after restart a distinct footer shares the display note with empty
        // summary — equal notes skip sourceKey recovery and would keep the ack.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_105
        const session = cache.getOrCreateSession(
            'notify-ack-restart-same-note',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const clearedKey = notifyFooterSourceKey({
            action: 'Waiting on upstream PR',
            summary: 'acme/app#42'
        })
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on upstream PR',
            sourceKey: clearedKey
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved:acme/app#42: status corrected, session not resumed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys
            ?.some((key) => key.startsWith(`nfs:${at}:`))).toBe(true)

        // Simulate hub restart: new cache, empty in-memory sourceKey map.
        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const replacementKey = notifyFooterSourceKey({
            action: 'Waiting on upstream PR',
            summary: ''
        })
        restarted.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on upstream PR',
            sourceKey: replacementKey
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        // Companion occurrence/fingerprint keys may remain so a rewind can
        // restore the earlier dismissal. The web badge keys off notify:<at>.
        expect(restarted.getSession(session.id)?.blockedAck?.keys ?? [])
            .not.toContain(`notify:${at}`)
    })

    it('drops notify:<at> after restart when rewind restores a same-clipped same-timestamp footer (#2998)', () => {
        // Review body: identity is display text, not the transcript occurrence.
        // After restart, two same-`at` footers with the same clipped note make
        // sourceKey recovery ambiguous, so dismiss stores only notify:<at>.
        // Rewind then retains that unbound key because projected fields match.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_198
        const shared = `https://github.com/acme/app/pull/42?${'x'.repeat(NOTIFY_NOTE_MAX_CHARS)}`
        const actionA = `${shared}&wait=acme/app#41`
        const actionB = `${shared}&wait=acme/app#99`
        const clipped = clampNotifyNote(actionA)
        expect(isClippedDisplayNotifyNote(clipped)).toBe(true)
        expect(clampNotifyNote(actionB)).toBe(clipped)
        const session = cache.getOrCreateSession(
            'notify-ack-restart-rewind-same-clip',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage(actionA), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            sourceKey: notifyFooterSourceKey({ action: actionA }),
            messageId: messageA.id
        })
        const messageB = store.messages.addMessage(
            session.id, footerMessage(actionB), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            sourceKey: notifyFooterSourceKey({ action: actionB }),
            messageId: messageB.id
        })

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
        expect(restarted.getSession(session.id)?.lastNotify?.note).toBe(clipped)
    })

    it('drops notify:<at> after restart when rewind restores an identical-text same-timestamp footer (#2998)', () => {
        // sourceKey cannot tell two identical footer texts apart. The
        // transcript message id can.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_199
        const action = 'Waiting on acme/app#42'
        const sourceKey = notifyFooterSourceKey({ action })
        const session = cache.getOrCreateSession(
            'notify-ack-restart-rewind-identical-text',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        const messageA = store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: action,
            sourceKey,
            messageId: messageA.id
        })
        const messageB = store.messages.addMessage(
            session.id, footerMessage, 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: action,
            sourceKey,
            messageId: messageB.id
        })

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('drops notify:<at> after upgrade when dismissing an identical later footer without a stored message id (#2998)', () => {
        // Upgraded hubs can still hold lastNotify with a null message id.
        // Two imported rows share timestamp and identical text, so unique
        // recovery fails and a text fingerprint would survive rewind.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_197
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-upgrade-identical-text',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        const messageA = store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        store.messages.addMessage(
            session.id, footerMessage, 'footer-b', undefined, at, at
        )
        // Pre-upgrade projection: footer B is current, but no message id.
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action },
            'default'
        )

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('drops notify:<at> after upgrade when identical footers share a stored receipt time (#2998)', () => {
        // Pre-upgrade import: two identical same-at rows can also share
        // receivedAt. Receipt-constrained recovery then returns null, the
        // dismissal stores a text fingerprint and no row id, and rewind
        // must not keep notify:<at> just because the earlier footer has
        // the same fingerprint.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_198
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-upgrade-identical-shared-receipt',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        const messageA = store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        store.messages.addMessage(
            session.id, footerMessage, 'footer-b', undefined, at, at
        )
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action, receivedAt: at },
            'default'
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.lastNotifyReceivedAt)
            .toBe(at)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.lastNotifyMessageId)
            .toBeNull()

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys.some((key) => key.startsWith(`nfi:${at}:`))).toBe(false)
        expect(keys.some((key) => key.startsWith(`nfs:${at}:`))).toBe(true)

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck?.keys ?? [])
            .not.toContain(`notify:${at}`)
    })

    it('drops notify:<at> after upgrade when an untimestamped import has more than 64 same-at rows (#2998)', () => {
        // getMessagesByCreatedAt fail-closes above 64 shared stamps. Unique
        // recovery then yields neither a message id nor a fingerprint, and
        // rewind keeps an unbound notify:<at> when the restored footer matches
        // the dismissed display fields.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_198
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-upgrade-created-at-cap',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        const messageA = store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        store.messages.addMessage(
            session.id, footerMessage, 'footer-b', undefined, at, at
        )
        for (let i = 0; i < 64; i += 1) {
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: `pad-${i}` } },
                `pad-${i}`,
                undefined,
                at,
                at
            )
        }
        expect(store.messages.getMessagesByCreatedAt(session.id, at)).toEqual([])
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action },
            'default'
        )

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('keeps the later identical footer dismissed when rewind retains that over-cap row (#2998)', () => {
        // Over-cap recovery can name the later identical row, but without a
        // stored projection id that guess is not the original occurrence.
        // Leave the dismissal unbound so rewind drops notify:<at> (#2998).
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_197
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-upgrade-created-at-cap-retain',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        const messageB = store.messages.addMessage(
            session.id, footerMessage, 'footer-b', undefined, at, at
        )
        for (let i = 0; i < 64; i += 1) {
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: `pad-${i}` } },
                `pad-${i}`,
                undefined,
                at,
                at
            )
        }
        expect(store.messages.getMessagesByCreatedAt(session.id, at)).toEqual([])
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action },
            'default'
        )

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).toContain(`notify:${at}`)
        expect(keys).not.toContain(notifyFooterOccurrenceAckKey(at, messageB.id))

        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: messageB.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('drops an unbound notify:<at> on rewind when the dismissed row cannot be established (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_196
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-unbound-rewind',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action },
            'default'
        )
        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toEqual([`notify:${at}`])

        const restored = store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action
                                })}`
                            }]
                        }
                    }
                }
            },
            'footer-a',
            undefined,
            at,
            at
        )
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: restored.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('keeps the earlier footer dismissed when a same-timestamp replacement is rewound (#2998)', () => {
        // Review Major: dismiss A, ingest B at the same timestamp, rewind B.
        // Dropping notify:<at> for B must not delete A's occurrence binding.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_195
        const session = cache.getOrCreateSession(
            'notify-ack-same-at-replace-rewind',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, messageA.id))

        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, messageA.id))
        // Companion-only storage must not publish nfi/nfs as client keys, and
        // must not publish an empty key list (watermark fallback). A null
        // acknowledgement leaves the replacement footer visible.
        expect(cache.getSession(session.id)?.blockedAck).toBeFalsy()
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        expect(cache.getSession(session.id)?.blockedAck).toBeTruthy()
    })

    it('does not decode the full transcript when live ingest rejects a stale footer (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_194
        const session = cache.getOrCreateSession(
            'notify-ack-stale-ingest-no-full-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        for (let i = 0; i < 65; i += 1) {
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: `pad-${i}` } },
                `pad-${i}`,
                undefined,
                at,
                at
            )
        }
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: at + 10,
            note: 'Waiting on acme/app#99',
            messageId: 'newer-footer'
        })
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: at + 10, note: 'Waiting on acme/app#99' },
            'default'
        )

        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(fullScans).toBe(0)
        expect(cache.getSession(session.id)?.lastNotify?.at).toBe(at + 10)
    })

    it('drops an unbound notify:<at> when rewind restores A after a later footer C (#2998)', () => {
        // Review Major: dismiss B after it replaces A at T, then C at T2
        // becomes current. After upgrade the dismissal is only notify:T.
        // Rewind past B and C restores A; C's different timestamp must not
        // keep A's badge hidden under B's unbound key.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_191
        const session = cache.getOrCreateSession(
            'notify-ack-unbound-abc-rewind',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: 'Waiting on acme/app#99' },
            'default'
        )
        store.sessions.setSessionBlockedAck(
            session.id,
            { at: at + 1_000, reason: 'handled out of band', keys: [`notify:${at}`] },
            'default'
        )
        store.messages.addMessage(
            session.id,
            footerMessage('Waiting on acme/app#7'),
            'footer-c',
            undefined,
            at + 10,
            at + 10
        )
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: at + 10, note: 'Waiting on acme/app#7' },
            'default'
        )

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        const messageA = store.messages.getAllMessages(session.id)
            .find((row) => row.localId === 'footer-a')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            messageId: messageA?.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(restarted.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('keeps A dismissed after rewinding through undismissed B (#2998)', () => {
        // Review Major: dismiss A and C, leave B open. Rewind C restores B
        // and must not erase A's occurrence binding. A second rewind to A
        // must keep A's dismissal.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_190
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-through-open-sibling',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        const messageC = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#7'), 'footer-c', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#7',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#7' }),
            messageId: messageC.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 2_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, messageA.id))

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-c')
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            messageId: messageB.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, messageA.id))
        // B is undismissed. Companion-only storage publishes a null ack so
        // B's badge stays visible instead of watermark-hiding it.
        expect(cache.getSession(session.id)?.blockedAck).toBeFalsy()
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        expect(cache.getSession(session.id)?.blockedAck).toBeTruthy()
    })

    it('does not bind an upgraded dismissal from receipt time when derivation selected another row (#2998)', () => {
        // Old hub kept A when B arrived with the same timestamp/status/note.
        // Receipt time can still name A, but derivation now selects B.
        // Without a stored row id, leave the dismissal unbound rather than
        // attaching it from receipt, status, and display text alone.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_189
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-upgrade-receipt-bind',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        const messageA = store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action, receivedAt: at },
            'default'
        )
        const messageB = store.messages.addMessage(
            session.id, footerMessage, 'footer-b', undefined, at, at + 5
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.lastNotifyReceivedAt)
            .toBe(at)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.lastNotifyMessageId)
            .toBeNull()

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).toContain(`notify:${at}`)
        expect(keys).not.toContain(notifyFooterOccurrenceAckKey(at, messageA.id))
        expect(keys).not.toContain(notifyFooterOccurrenceAckKey(at, messageB.id))

        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        restarted.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: messageA.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
    })

    it('does not bind an upgraded dismissal to a sole surviving row with a different receipt time (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_205
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-upgrade-sole-survivor-receipt',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        const messageA = store.messages.addMessage(
            session.id, footerMessage, 'footer-a', undefined, at, at
        )
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action, receivedAt: at + 5 },
            'default'
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.lastNotifyMessageId)
            .toBeNull()

        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).not.toContain(notifyFooterOccurrenceAckKey(at, messageA.id))
        expect(keys.some((key) => key.startsWith(`nfs:${at}:`))).toBe(false)
    })

    it('rejects a notify dismissal that omits the projection revision (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_206
        const session = cache.getOrCreateSession(
            'notify-ack-missing-revision',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(() => cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`
        )).toThrow(BlockedAckStaleProjectionError)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
    })

    it('does not decode the full transcript when a newer live footer arrives (#2998)', () => {
        const store = new Store(':memory:')
        const at = 1_700_000_000_188
        const session = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
            .getOrCreateSession(
                'notify-ack-newer-ingest-no-full-scan',
                { path: '/tmp/project', host: 'localhost' },
                null,
                'default'
            )
        for (let i = 0; i < 65; i += 1) {
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: `pad-${i}` } },
                `pad-${i}`,
                undefined,
                at,
                at
            )
        }
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: 'Waiting on acme/app#41' },
            'default'
        )
        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        restarted.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: at + 10,
            note: 'Waiting on acme/app#99',
            messageId: 'newer-footer'
        })
        expect(fullScans).toBe(0)
        expect(restarted.getSession(session.id)?.lastNotify?.at).toBe(at + 10)
    })

    it('does not bind a delayed footer dismissal to a same-at replacement (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_203
        const session = cache.getOrCreateSession(
            'notify-ack-delayed-dismiss-replacement',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        const observedRevision = cache.getSession(session.id)?.notifyUpdatedAt
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at + 5
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        expect(() => cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            observedRevision
        )).toThrow()
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).not.toContain(`notify:${at}`)
        expect(keys).not.toContain(notifyFooterOccurrenceAckKey(at, messageB.id))
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')
        const currentRevision = cache.getSession(session.id)?.notifyUpdatedAt
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 2_000,
            `notify:${at}`,
            currentRevision
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, messageB.id))
    })

    it('drops a stale notify:<at> when rewind removes the dismissed footer before a same-at replacement (#2998)', () => {
        // Dismiss A at T, rewind past A so no footer is projected, then ingest
        // a distinct B at T. The leftover timestamp key must not hide B.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_202
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-empty-then-same-at',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        store.messages.truncateMessagesFromLocalId(session.id, 'footer-a')
        cache.replaceNotifyAfterTruncate(session.id, null)
        const arrivedAt = Date.now()
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, arrivedAt
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            receivedAt: arrivedAt,
            messageId: messageB.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')
    })

    it('does not decode the full transcript on rewind when no occurrence bindings exist (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_200
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-no-bindings-no-full-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const message = store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            'footer-a',
            undefined,
            at,
            at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            messageId: message.id
        })

        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            messageId: message.id
        })
        expect(fullScans).toBe(0)
    })

    it('does not decode the full transcript on over-cap rewind when the restored row id is known (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_204
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-over-cap-no-full-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        let messageId = ''
        for (let i = 0; i < 65; i += 1) {
            const message = store.messages.addMessage(
                session.id,
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                        version: 1,
                                        status: 'blocked',
                                        action: i === 64 ? 'Waiting on acme/app#42' : `pad-${i}`
                                    })}`
                                }]
                            }
                        }
                    }
                },
                `pad-${i}`,
                undefined,
                at,
                at
            )
            if (i === 64) messageId = message.id
        }
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            messageId
        })

        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            messageId
        })
        expect(fullScans).toBe(0)
    })

    it('does not decode the full transcript on first over-cap dismissal after restart (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_207
        const session = cache.getOrCreateSession(
            'notify-ack-dismiss-over-cap-no-full-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        let messageId = ''
        for (let i = 0; i < 65; i += 1) {
            const message = store.messages.addMessage(
                session.id,
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                        version: 1,
                                        status: 'blocked',
                                        action: i === 64 ? 'Waiting on acme/app#42' : `pad-${i}`
                                    })}`
                                }]
                            }
                        }
                    }
                },
                `pad-${i}`,
                undefined,
                at,
                at
            )
            if (i === 64) messageId = message.id
        }
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#42' }),
            messageId
        })
        const restarted = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        restarted.getOrCreateSession(
            session.id,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        restarted.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            (restarted.refreshSession(session.id) ?? restarted.getSession(session.id))?.notifyUpdatedAt
        )
        expect(fullScans).toBe(0)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, messageId))
    })

    it('drops notify:<at> when clipped display notes hide a distinct source footer', () => {
        const { cache, store } = makeCache()
        const at = 1_700_000_000_200
        const longUrl = `https://github.com/acme/app/pull/42?${'x'.repeat(NOTIFY_NOTE_MAX_CHARS)}`
        const clipped = clampNotifyNote(longUrl)
        expect(isClippedDisplayNotifyNote(clipped)).toBe(true)
        const session = cache.getOrCreateSession(
            'notify-ack-clipped-replace',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            sourceKey: notifyFooterSourceKey({ action: longUrl })
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved: github closed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            sourceKey: notifyFooterSourceKey({
                action: longUrl,
                summary: 'Production approval still needed'
            })
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
    })

    it('keeps notify:<at> on exact clipped replay with the same sourceKey', () => {
        const { cache, store } = makeCache()
        const at = 1_700_000_000_300
        const longUrl = `https://github.com/acme/app/pull/42?${'y'.repeat(NOTIFY_NOTE_MAX_CHARS)}`
        const clipped = clampNotifyNote(longUrl)
        const sourceKey = notifyFooterSourceKey({ action: longUrl })
        const session = cache.getOrCreateSession(
            'notify-ack-clipped-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            sourceKey
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped,
            sourceKey
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toContain(`notify:${at}`)
    })

    it('keeps notify:<at> when replaying a joined note over a legacy action-only store', () => {
        const { cache, store } = makeCache()
        const at = 1_700_000_000_350
        const session = cache.getOrCreateSession(
            'notify-ack-legacy-action-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const sourceKey = notifyFooterSourceKey({
            action: 'Waiting on acme/app#42',
            summary: 'Need prod creds'
        })
        // Pre-upgrade: display note was action alone; dismissal keyed on at.
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            sourceKey
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42\nNeed prod creds',
            sourceKey
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toContain(`notify:${at}`)
    })

    it('keeps notify:<at> when rewind restores a dismissed footer after a replacement', () => {
        // Bot Minor: dismiss A, report B (sourceKey=B), rewind restores A —
        // map must not keep B or A's replay drops the ack.
        const { cache, store } = makeCache()
        const atA = 1_700_000_000_370
        const atB = atA + 10_000
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-restore',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const keyA = notifyFooterSourceKey({
            action: 'Waiting on acme/app#42',
            summary: 'Waiting on acme/app#42'
        })
        const keyB = notifyFooterSourceKey({ action: 'Waiting on acme/app#99' })
        const messageA = store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42',
                                    summary: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            'footer-a',
            undefined,
            atA,
            atA
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: atA,
            note: 'Waiting on acme/app#42',
            sourceKey: keyA,
            messageId: messageA.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            atA + 1_000,
            `notify:${atA}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: atB,
            note: 'Waiting on acme/app#99',
            sourceKey: keyB
        })
        // Rewind restores footer A in the projection.
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at: atA,
            note: 'Waiting on acme/app#42',
            messageId: messageA.id
        })
        // Replay of A after rewind must keep the dismissal.
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: atA,
            note: 'Waiting on acme/app#42',
            sourceKey: keyA
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toContain(`notify:${atA}`)
    })

    it('drops notify:<at> when rewind restores a failed footer that shares text with a cleared blocked wait (#2967)', () => {
        // Bot Major: untimestamped import can stamp failed + blocked at the
        // same `at` with identical action/summary. Binding must include status
        // so the failed restore cannot inherit the blocked clear.
        const { cache, store } = makeCache()
        const at = 1_700_000_000_379
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-failed-inherits',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const sourceKey = notifyFooterSourceKey({
            action: 'Waiting on acme/app#42',
            summary: 'Waiting on acme/app#42'
        })
        cache.setSessionLastNotify(session.id, {
            status: 'failed',
            at,
            note: 'Waiting on acme/app#42',
            sourceKey
        })
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            sourceKey
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved:acme/app#42: status corrected, session not resumed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'failed',
                                    action: 'Waiting on acme/app#42',
                                    summary: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            undefined,
            undefined,
            at,
            at
        )
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'failed',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toBeNull()
        expect(cache.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('keeps acknowledgement binding keys under the 256-char schema limit (#2967)', () => {
        // Bot Major: percent-encoded action+summary blew past z.string().max(256)
        // and invalidated web session SSE updates.
        const { cache, store } = makeCache()
        const at = 1_700_000_000_378
        const session = cache.getOrCreateSession(
            'notify-ack-binding-schema-cap',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const action = '等待上游合并'.repeat(30)
        const summary = '需要生产凭据才能继续部署验证'.repeat(10)
        const sourceKey = notifyFooterSourceKey({ action, summary })
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clampNotifyNote(`${action}\n${summary}`),
            sourceKey
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys.some((key) => key.startsWith(`nfs:${at}:`))).toBe(true)
        for (const key of keys) {
            expect(key.length).toBeLessThanOrEqual(256)
        }
        expect(() => SessionBlockedAckSchema.parse({
            at: at + 1_000,
            reason: 'handled out of band',
            keys
        })).not.toThrow()
        expect(notifyFooterAckBindingKey(at, 'blocked', sourceKey).length).toBeLessThanOrEqual(256)
    })

    it('drops notify:<at> when a newer footer masks a same-at ack collision on rewind (#2967)', () => {
        // Bot Major: A (open) and B (auto-cleared) share `at`; C is newer.
        // Rewinding past B+C restores A — must not keep B's acknowledgement.
        const { cache, store } = makeCache()
        const at = 1_700_000_000_380
        const atC = at + 20_000
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-third-footer',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const keyA = notifyFooterSourceKey({ action: 'Waiting on acme/app#42' })
        const keyB = notifyFooterSourceKey({ action: 'Waiting on acme/app#99' })
        const keyC = notifyFooterSourceKey({ action: 'Waiting on acme/app#7' })
        // A first (never cleared).
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            sourceKey: keyA
        })
        // Same-at replacement B, then auto-clear B.
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: keyB
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved:acme/app#99: status corrected, session not resumed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        // Newer footer C — projection no longer same-at with A/B.
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: atC,
            note: 'Waiting on acme/app#7',
            sourceKey: keyC
        })
        store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42',
                                    summary: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            undefined,
            undefined,
            at,
            at
        )
        // Rewind restores A while previous projection was C (distinct `at`).
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toBeNull()
        expect(cache.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('drops notify:<at> when rewind restores a different same-timestamp footer (#2967)', () => {
        // Bot Major: untimestamped imports share `at`. Auto-clear of B must
        // not hide restored A when both stamped at T.
        const { cache, store } = makeCache()
        const at = 1_700_000_000_380
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-same-at',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const keyB = notifyFooterSourceKey({ action: 'Waiting on acme/app#99' })
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: keyB
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved:acme/app#99: status corrected, session not resumed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42',
                                    summary: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            undefined,
            undefined,
            at,
            at
        )
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toBeNull()
        expect(cache.getSession(session.id)?.blockedAck).toBeFalsy()
    })

    it('drops notify:<at> when prompt clears projection before rewind restores older wait (#2967)', () => {
        // Bot Major follow-up: delivery clears lastNotify but keeps the ack
        // key; rewind then has previous=null and must still invalidate the
        // colliding footer key so restored A is not hidden under B's clear.
        const { cache, store } = makeCache()
        const at = 1_700_000_000_381
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-after-prompt',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const keyB = notifyFooterSourceKey({ action: 'Waiting on acme/app#99' })
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: keyB
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved:acme/app#99: status corrected, session not resumed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        // Prompt delivery: clear projected footer, leave acknowledgement.
        cache.clearSessionLastNotify(session.id, at + 2_000)
        expect(cache.getSession(session.id)?.lastNotify).toBeNull()
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toContain(`notify:${at}`)

        store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42',
                                    summary: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            undefined,
            undefined,
            at,
            at
        )
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42'
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toBeNull()
        expect(cache.getSession(session.id)?.blockedAck).toBeFalsy()
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#42')
    })

    it('drops notify:<at> when clipped prior recovery excludes the incoming replacement', () => {
        // Bot Minor: after restart the prior row is outside the recovery window;
        // the incoming clipped footer must not supply its own prior identity.
        const { cache, store } = makeCache()
        const at = 1_700_000_000_360
        // Shared long prefix so clamp truncates before the distinguishing suffix.
        const shared = `https://github.com/acme/app/pull/42?${'x'.repeat(NOTIFY_NOTE_MAX_CHARS)}`
        const priorAction = `${shared}&prior=1`
        const nextAction = `${shared}&next=2&condition=replacement`
        const clipped = clampNotifyNote(priorAction)
        expect(isClippedDisplayNotifyNote(clipped)).toBe(true)
        // Same clipped display prefix for a distinct condition.
        expect(clampNotifyNote(nextAction)).toBe(clipped)

        const session = cache.getOrCreateSession(
            'notify-ack-clipped-incoming-exclude',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        // Simulate restart: prior clipped note in cache, no in-memory sourceKey.
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: clipped
        })
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved: github closed',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )

        const incoming = store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: nextAction,
                                    summary: 'Replacement condition'
                                })}`
                            }]
                        }
                    }
                }
            },
            undefined,
            undefined,
            at,
            at
        )

        cache.setSessionLastNotify(
            session.id,
            {
                status: 'blocked',
                at,
                note: clipped,
                sourceKey: notifyFooterSourceKey({
                    action: nextAction,
                    summary: 'Replacement condition'
                })
            },
            { excludeMessageId: incoming.id }
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
    })
})

describe('watermark to keyed ack preserves covered request dismissals', () => {
    it('adds request keys covered by the watermark when auto-clearing a footer', () => {
        const { cache, store } = makeCache()
        const footerAt = 1_700_000_000_400
        const requestSince = footerAt - 5_000
        const session = cache.getOrCreateSession(
            'notify-ack-watermark-preserve',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: footerAt,
            note: 'Waiting on acme/app#42'
        })
        // Keyless manual dismissal (watermark covers pending prompts).
        cache.setSessionBlockedAck(session.id, 'handled out of band', requestSince + 1_000)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys)
            .toBeNull()

        const live = cache.getSession(session.id)!
        live.agentState = {
            requests: {
                'tool-1': {
                    tool: 'AskUserQuestion',
                    arguments: { questions: [] },
                    createdAt: requestSince
                }
            }
        }

        // Auto-clear adds the footer key — must preserve the covered request.
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved: github closed',
            footerAt,
            `notify:${footerAt}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).toContain(`notify:${footerAt}`)
        expect(keys).toContain('request:tool-1')
    })

    it('preserves requests without createdAt using session.updatedAt fallback', () => {
        const { cache, store } = makeCache()
        const footerAt = 1_700_000_000_500
        const session = cache.getOrCreateSession(
            'notify-ack-watermark-no-created',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: footerAt,
            note: 'Waiting on acme/app#42'
        })
        const live = cache.getSession(session.id)!
        // Stamp updatedAt before the watermark so the fallback is covered.
        live.updatedAt = footerAt - 2_000
        live.agentState = {
            requests: {
                'tool-2': {
                    tool: 'AskUserQuestion',
                    arguments: { questions: [] }
                }
            }
        }
        cache.setSessionBlockedAck(session.id, 'handled out of band', footerAt - 1_000)
        cache.setSessionBlockedAck(
            session.id,
            'auto-resolved: github closed',
            footerAt,
            `notify:${footerAt}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).toContain(`notify:${footerAt}`)
        expect(keys).toContain('request:tool-2')
    })
})

describe('lastNotify clearing on turn start (#1717)', () => {
    it('keeps the footer while the prompt is only QUEUED, clears on delivery', () => {
        // Queueing is optimistic: an idempotent retry of an already-consumed
        // message reuses its row and starts no turn, and a prompt can be
        // cancelled before the agent ever sees it. Clearing here erased live
        // blockers in both cases, so the clear lives on confirmed delivery.
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-clear-queued')

        cache.markMessageQueued(id)
        expect(cache.getSession(id)?.lastNotify?.status).toBe('blocked')

        cache.clearSessionLastNotify(id)
        expect(cache.getSession(id)?.lastNotify).toBeNull()
    })

    it('clears when the CLI reports the agent started thinking', () => {
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-clear-alive')

        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })

        expect(cache.getSession(id)?.lastNotify).toBeNull()
    })

    it('keeps the footer while the session stays idle', () => {
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-keep-idle')

        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: false })

        expect(cache.getSession(id)?.lastNotify?.status).toBe('blocked')
    })

    it('does not re-clear on every keep-alive of an already-thinking session', () => {
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-keep-thinking')
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })

        // A footer arriving mid-turn must survive later keep-alives that carry
        // no rising edge, or a blocked report would be erased the moment the
        // next keep-alive tick lands.
        cache.setSessionLastNotify(id, { status: 'blocked', at: Date.now() + 1_000, note: 'still stuck' })
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })

        expect(cache.getSession(id)?.lastNotify?.status).toBe('blocked')
    })
})

describe('footer timestamp boundary on the live path (#1717)', () => {
    it('rejects a delayed footer stamped before the operator reply', () => {
        // `clearSessionLastNotify` nulls `last_notify_at`, so the store's
        // monotonic check has nothing to compare against, and Claude replays
        // keep their original timestamps. The turn that cleared it is the
        // boundary — anything older was answered by the prompt that started it.
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-boundary')
        const beforeReply = Date.now() - 60_000

        cache.markMessageQueued(id)
        cache.clearSessionLastNotify(id)
        expect(cache.getSession(id)?.lastNotify).toBeNull()

        cache.setSessionLastNotify(id, { status: 'blocked', at: beforeReply, note: 'stale replay' })

        expect(cache.getSession(id)?.lastNotify ?? null).toBeNull()
    })

    it('rejects a delayed footer that arrives after the reply turn ended', () => {
        // The gap the earlier `activeTurnStartedAt` version missed: that field
        // resets when the agent goes idle, so once the turn ends both it and
        // `last_notify_at` are null and the stale footer was accepted. The
        // persisted clear watermark has to outlive the turn.
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-boundary-after-turn')
        const beforeReply = Date.now() - 60_000

        cache.markMessageQueued(id)
        cache.clearSessionLastNotify(id)
        // Turn ends; agent goes idle without emitting another footer.
        cache.handleSessionEnd({ sid: id, time: Date.now() })

        cache.setSessionLastNotify(id, { status: 'blocked', at: beforeReply, note: 'stale replay' })

        expect(cache.getSession(id)?.lastNotify ?? null).toBeNull()
    })

    it('still accepts a footer from the current turn', () => {
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'notify-boundary-live')

        cache.markMessageQueued(id)
        cache.clearSessionLastNotify(id)
        cache.setSessionLastNotify(id, { status: 'blocked', at: Date.now() + 1_000, note: 'stuck again' })

        expect(cache.getSession(id)?.lastNotify?.note).toBe('stuck again')
    })
})

describe('importing a transcript does not reopen an answered blocker (#1717)', () => {
    it('derives the blocker from the imported conversation, not from import-time arrival', async () => {
        // An import replays historical rows through live ingestion, which is
        // the wrong shape twice over: the imported reply never passes through
        // the CLI delivery callback, so nothing clears the footer it answered;
        // and every imported row is stamped with the SAME hub arrival (import
        // time) while imported replies keep their historical invocation times,
        // so arrival cannot order them either. The conversation entered Blocked
        // on a footer its own transcript answers.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'import-answered',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const historical = Date.now() - 86_400_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needed a key' })

        // The transcript: blocked footer, the operator's reply, then an
        // assistant turn carrying no footer at all.
        // Written exactly as the importer writes them — `addImportedMessage`,
        // not `addMessage`. Using the live insert here modelled an import that
        // does not exist: it stamps arrival at `now` while the importer stamps
        // the transcript's own time, which is the whole distinction the
        // reconciliation turns on.
        const rows = [
            store.messages.addImportedMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
                }
            }, 'imported-footer', historical).message,
            store.messages.addImportedMessage(session.id, {
                role: 'user',
                content: { type: 'text', text: 'here is the key' },
                meta: { sentFrom: 'webapp' }
            }, 'imported-reply', historical + 1_000).message,
            store.messages.addImportedMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: 'All done.' }] } }
                }
            }, 'imported-tail', historical + 2_000).message
        ]

        // Replayed through live ingestion exactly as the importer does.
        for (const message of rows) {
            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session.id,
                message: {
                    id: message.id,
                    seq: message.seq,
                    localId: message.localId,
                    content: message.content,
                    createdAt: message.createdAt,
                    receivedAt: message.receivedAt,
                    invokedAt: message.invokedAt
                }
            })
        }
        // Live ingestion alone leaves the answered footer standing.
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('does not reopen an answered imported blocker when a rewind retains it', async () => {
        // The reviewer's sequence: import (footer, reply, footerless reply),
        // resume, send another prompt, then rewind to that prompt so the
        // imported prefix survives. Rewind reconciliation re-derives from the
        // retained transcript — and an imported row used to carry the
        // transcript's time in `invoked_at` but IMPORT time in `received_at`,
        // so the imported footer looked newer than the imported reply that
        // answered it and the replacement write reopened the blocker.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'import-then-rewind',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const historical = Date.now() - 86_400_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needed a key' })

        // Imported prefix, written the way the importer writes it.
        store.messages.addImportedMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, 'imported-footer', historical)
        store.messages.addImportedMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here is the key' },
            meta: { sentFrom: 'webapp' }
        }, 'imported-reply', historical + 1_000)
        store.messages.addImportedMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: 'All done.' }] } }
            }
        }, 'imported-tail', historical + 2_000)

        // What the rewind reconciliation does with the retained prefix.
        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('keeps an unanswered footer when the import has no timestamps at all', async () => {
        // A Codex Desktop transcript carries no per-message timestamps, so the
        // importer stamps every row with the same import time. Comparing
        // arrival alone then made the transcript's FINAL message — an
        // unanswered blocked footer — compare equal to the prompt that started
        // it and read as already answered, so the conversation went missing
        // from Blocked entirely. Native transcript order breaks the tie.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'import-no-timestamps',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const importedAt = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a decision' })

        // Prompt first, then the footer — same timestamp, order carried by seq.
        store.messages.addImportedMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'off you go' },
            meta: { sentFrom: 'webapp' }
        }, 'codex-prompt', importedAt)
        store.messages.addImportedMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, 'codex-footer', importedAt)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        expect(engine.getSession(session.id)?.lastNotify?.note).toBe('needs a decision')
    })

    it('keeps the final blocker of a MULTI-TURN untimestamped import', async () => {
        // Two turns, no timestamps anywhere: the importer stamps every row
        // identically. The first turn's footer then sets an author cutoff
        // EQUAL to the final footer's author time, and an at-or-older
        // comparison discarded a blocker that is both unanswered and the last
        // thing in the transcript. Where the author clock cannot discriminate,
        // position already has.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'import-two-turns',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const importedAt = Date.now()
        const footerText = (status: string, summary: string) => 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status, summary })
        const agent = (text: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text }] } }
            }
        })

        // Turn one: blocked, then answered.
        store.messages.addImportedMessage(session.id, agent(footerText('blocked', 'turn one')), 'f1', importedAt)
        store.messages.addImportedMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'p1', importedAt)
        // Turn two: the operator prompts again, and it ends blocked.
        store.messages.addImportedMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'now this' },
            meta: { sentFrom: 'webapp' }
        }, 'p2', importedAt)
        store.messages.addImportedMessage(session.id, agent(footerText('blocked', 'turn two')), 'f2', importedAt)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        expect(engine.getSession(session.id)?.lastNotify?.note).toBe('turn two')
    })

    it('keeps the final blocker when both turns report the SAME footer text', async () => {
        // The round-14 identity check keyed on the footer's text, and an
        // untimestamped import gives every row one timestamp — so two distinct
        // turns reporting the same status and note collapsed to one identity
        // and the second was discarded as a replay. My own multi-turn test
        // used different notes, so it could not see this. An imported row
        // carries the transcript's message id, which says they are two
        // different messages however identical their text.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'import-identical-footers',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const importedAt = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        const agent = () => ({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        })

        store.messages.addImportedMessage(session.id, agent(), 'f1', importedAt)
        store.messages.addImportedMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'p1', importedAt)
        // Identical text to the first footer, but a different turn.
        store.messages.addImportedMessage(session.id, agent(), 'f2', importedAt)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('rejects an EXACT replay of an answered footer on rewind', async () => {
        // Claude transcript rows keep their author timestamp and arrive with
        // no outer local id, so the same footer can be stored a second time
        // after the reply that answered it. Live ingestion refuses it on the
        // equal author timestamp — but making the reconciliation comparison
        // strict (so untimestamped imports could work at all) meant an equal
        // author time now PASSED there. Identity is what separates the two: a
        // replay is the same status, note and timestamp as something already
        // superseded; a new footer in an untimestamped import is not.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'rewind-exact-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const base = Date.now() - 600_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        const agentFooter = () => ({
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        })

        store.messages.addMessage(session.id, agentFooter(), undefined, null, base, base)
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'reply-1', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(session.id, ['reply-1'], base + 2_000)
        // The SAME footer stored again, after the reply.
        store.messages.addMessage(session.id, agentFooter(), undefined, null, base, base + 3_000)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('uses hub arrival for a LOCAL reply, whose invokedAt is the runner clock', async () => {
        // A prompt typed straight into a local Claude terminal never went
        // through the hub queue, so it has no local id and `invoked_at` is the
        // transcript's own clock. Measuring that against a footer's hub
        // arrival is the cross-clock comparison this area exists to avoid: on
        // a slow-enough runner a LATER local reply sorted before an EARLIER
        // footer's arrival, and a rewind retaining both restored a blocker the
        // operator had already answered.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'rewind-local-reply',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const hubNow = Date.now()
        const RUNNER_BEHIND = 3_600_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })

        // Footer: arrived at the hub an hour ago by the hub's clock.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, hubNow - RUNNER_BEHIND, hubNow - 60_000)
        // Local reply, answering it: no localId, so its invokedAt is the
        // runner's clock and reads as an hour BEFORE the footer's arrival.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'cli' }
        }, undefined, null, hubNow - RUNNER_BEHIND + 1_000, hubNow)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('persists the replay cutoff across a rewind, so a late footer still cannot return', async () => {
        // Reconciliation computes an author cutoff from the retained history,
        // and the replacement write used to reset it to null. A footer from
        // the retained, already-answered turn that reaches the hub for the
        // FIRST time after the rewind then arrives fresh, so arrival cannot
        // reject it and only the cutoff can.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'rewind-cutoff',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const base = Date.now() - 600_000
        const footerText = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'original' })

        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, base, base)
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'reply-1', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(session.id, ['reply-1'], base + 2_000)

        // The rewind retains the footer and the reply that answered it.
        engine.reconcileNotifySignalAfterImport(session.id)
        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        expect(row?.lastNotifyClearedAuthorAt).toBe(base)

        // A footer from that answered turn, arriving only now.
        engine.getSession(session.id)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: 'late-1',
                seq: 99,
                localId: null,
                createdAt: base - 5_000,
                receivedAt: Date.now(),
                content: {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
                    }
                }
            }
        })

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('does not restore, on rewind, a replay that live ingestion rejected', async () => {
        // Live ingestion rejects an older footer replay using the author time
        // of the footer the reply superseded — but that cutoff is SESSION
        // state, so a derivation reading only the transcript cannot see it.
        // Rewind retaining both the reply and the replay therefore handed the
        // replay back as the blocker, reopening an answered turn. The
        // transcript carries the equivalent: a footer that arrived before the
        // reply belongs to a turn the reply superseded, so nothing authored at
        // or before it can be current.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'rewind-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const base = Date.now() - 600_000
        const footerAt = (at: number, summary: string) => 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary })

        // The agent blocked, and the operator answered.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerAt(base, 'original') }] } }
            }
        }, undefined, null, base, base)
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'reply-1', null, base + 1_000, base + 1_000)
        store.messages.markMessagesInvoked(session.id, ['reply-1'], base + 2_000)
        // A delayed replay of that same, already-answered turn: authored
        // BEFORE the original footer, but reaching the hub after the reply.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerAt(base, 'stale replay') }] } }
            }
        }, undefined, null, base - 5_000, base + 3_000)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('keeps a genuinely unanswered footer from an imported transcript', async () => {
        // Positive control: reconciliation must not simply wipe the signal.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'import-unanswered',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const historical = Date.now() - 86_400_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'still needs a key' })

        // Reply FIRST, then the agent blocks and nobody answers.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'off you go' },
            meta: { sentFrom: 'webapp' }
        }, 'early-reply', null, historical)
        store.messages.markMessagesInvoked(session.id, ['early-reply'], historical)
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, historical + 1_000)

        engine.reconcileNotifySignalAfterImport(session.id)

        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        expect(engine.getSession(session.id)?.lastNotify?.note).toBe('still needs a key')
    })
})

describe('cancelling a queued prompt cannot suppress the next blocker (#1717)', () => {
    it('ingests a genuine footer after a higher-numbered scheduled prompt is cancelled', () => {
        // Insertion `seq` is allocated as MAX(seq)+1, so deleting the
        // highest-numbered row frees its number for the next message to reuse.
        // Any boundary expressed as a POSITION therefore covers rows that do
        // not exist yet: acknowledge prompt A while a future-scheduled prompt B
        // holds the top number, cancel B, and the next footer is born beneath
        // the boundary and silently rejected — the session never enters
        // Blocked. The boundary is a hub timestamp, which deletion cannot
        // rewind, so there is nothing here to reuse.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession(
            'cancel-reuse',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.markSessionActive(session.id)
        const now = Date.now()

        // Prompt A, delivered.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'answer' },
            meta: { sentFrom: 'webapp' }
        }, 'prompt-a', null, now - 10_000, now - 10_000)
        // Prompt B, scheduled for later, taking the top seq.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'later' },
            meta: { sentFrom: 'webapp' }
        }, 'prompt-b', now + 3_600_000, now - 9_000, now - 9_000)
        store.messages.markMessagesInvoked(session.id, ['prompt-a'], now - 8_000)
        cache.clearSessionLastNotify(session.id, now - 8_000)

        // B is cancelled, freeing its number.
        store.messages.cancelQueuedMessage(session.id, 'prompt-b')

        // The agent then genuinely blocks, and the new row reuses B's number.
        cache.setSessionLastNotify(session.id, {
            status: 'blocked', at: now - 1_000, note: 'needs a key', receivedAt: now - 1_000
        })

        expect(cache.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('needs a key')
    })
})

describe('transferBlockedAck across a merge that copies its own messages (#1717)', () => {
    it('carries the dismissal onto the canonical session', () => {
        // The Codex Desktop duplicate reconciliation copies a duplicate's
        // messages into the canonical session and then deletes the source. It
        // never transferred the acknowledgement, so a footer the operator had
        // already dismissed became the canonical session's latest signal and
        // reappeared in Blocked — their decision undone by a merge they never
        // asked for.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_e: SyncEvent) => {} } as EventPublisher)
        const duplicate = cache.getOrCreateSession('dup', { path: '/tmp', host: 'h' }, null, 'default')
        const canonical = cache.getOrCreateSession('canon', { path: '/tmp', host: 'h' }, null, 'default')
        const at = Date.now()
        cache.setSessionBlockedAck(duplicate.id, 'handled out of band', at, 'notify:1000', cache.getSession(duplicate.id)?.notifyUpdatedAt)

        cache.transferBlockedAck(duplicate.id, canonical.id, 'default')

        const row = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(row?.blockedAckKeys).toEqual(['notify:1000'])
        expect(row?.blockedAckReason).toBe('handled out of band')
    })

    it('unions the two sets rather than replacing either', () => {
        // Each side having dismissed a DIFFERENT prompt must not make either
        // block again on the merged row.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_e: SyncEvent) => {} } as EventPublisher)
        const duplicate = cache.getOrCreateSession('dup2', { path: '/tmp', host: 'h' }, null, 'default')
        const canonical = cache.getOrCreateSession('canon2', { path: '/tmp', host: 'h' }, null, 'default')
        const at = Date.now()
        cache.setSessionBlockedAck(duplicate.id, 'theirs', at - 1_000, 'request:a')
        cache.setSessionBlockedAck(canonical.id, 'ours', at, 'request:b')

        cache.transferBlockedAck(duplicate.id, canonical.id, 'default')

        const keys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect([...keys].sort()).toEqual(['request:a', 'request:b'])
    })

    it('carries arrival and delivery across a message copy, so the pair stays ordered', () => {
        // The duplicate merge copies a footer AND the reply that answered it.
        // Re-stamping arrival at copy time made every copied row look like it
        // reached the hub now, so the footer no longer sat before its answer —
        // and with the copied reply never passing through the delivery
        // callback, the canonical row entered Blocked on a footer its own
        // combined transcript answers.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_e: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession('copy-order', { path: '/tmp', host: 'h' }, null, 'default')
        const base = Date.now() - 600_000

        const copied = store.messages.copyMessageToSession(session.id, {
            content: { role: 'user', content: { type: 'text', text: 'here you go' }, meta: { sentFrom: 'webapp' } },
            createdAt: base,
            localId: null,
            invokedAt: base + 1_000,
            scheduledAt: null,
            deliveryState: undefined,
            receivedAt: base,
            agentDelivered: 1
        })

        expect(copied.receivedAt).toBe(base)
        expect(copied.agentDelivered).toBe(1)
    })

    it('falls back to createdAt when copying history written before the column existed', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_e: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession('copy-legacy', { path: '/tmp', host: 'h' }, null, 'default')
        const base = Date.now() - 600_000

        const copied = store.messages.copyMessageToSession(session.id, {
            content: { role: 'user', content: { type: 'text', text: 'old' }, meta: { sentFrom: 'webapp' } },
            createdAt: base,
            localId: null,
            invokedAt: base,
            scheduledAt: null,
            deliveryState: undefined
        })

        expect(copied.receivedAt).toBe(base)
    })

    it('is a no-op when the source never dismissed anything', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_e: SyncEvent) => {} } as EventPublisher)
        const duplicate = cache.getOrCreateSession('dup3', { path: '/tmp', host: 'h' }, null, 'default')
        const canonical = cache.getOrCreateSession('canon3', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionBlockedAck(canonical.id, 'ours', Date.now(), 'request:b')

        cache.transferBlockedAck(duplicate.id, canonical.id, 'default')

        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys)
            .toEqual(['request:b'])
    })

    it('keeps a copied dismissed footer dismissed after rewind onto the new row id (#2998)', async () => {
        // Codex Desktop duplicate merge copies the winning footer under a new
        // message id and deletes the source. The occurrence key must follow
        // the surviving row, or rewind compares the new id with the deleted
        // source id and reopens the dismissal.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-nfi-copy',
            { codexSessionId: 'codex-thread-nfi-copy', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-nfi-copy',
            { codexSessionId: 'codex-thread-nfi-copy', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_193
        const action = 'Waiting on acme/app#42'
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `nfi-copy-pad-${i}`, at - 10_000)
        }
        const imported = store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }, 'dup-footer', at)
        const source = imported.message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-nfi-copy', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: source.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(duplicate.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, source.id))

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-nfi-copy'] })
        })
        expect(response.status).toBe(200)

        const copied = store.messages.getAllMessages(canonical.id)
            .find((row) => JSON.stringify(row.content).includes('AGENT_NOTIFY_SUMMARY'))
        expect(copied).toBeTruthy()
        expect(copied!.id).not.toBe(source.id)
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: copied!.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, copied!.id))
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(at, source.id))
        engine.stop()
        store.close()
    })

    it('does not transfer a content-deduped footer dismissal onto a distinct canonical row (#2998)', async () => {
        // Canonical has footer A plus a reply. Duplicate has a distinct
        // dismissed footer B with identical text and timestamp. Content
        // dedup discards B; remapping B's occurrence key onto A would make
        // rewind treat B's dismissal as A's.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-nfi-dedup',
            { codexSessionId: 'codex-thread-nfi-dedup', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-nfi-dedup',
            { codexSessionId: 'codex-thread-nfi-dedup', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_199
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `nfi-dedup-pad-${i}`, at - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'canon-footer', at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'thanks, continuing' }
        }, 'canon-reply', at + 1_000)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, 'dup-footer', at
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-nfi-dedup', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: duplicateFooter.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(duplicate.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(at, duplicateFooter.id))

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-nfi-dedup'] })
        })
        expect(response.status).toBe(200)

        store.messages.truncateMessagesFromLocalId(canonical.id, 'canon-reply')
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))
        engine.stop()
        store.close()
    })

    it('does not remap a Codex positional footer id onto a different snapshot (#2998)', async () => {
        // Codex Desktop local ids are thread+index. Two snapshots can place
        // identical-looking footers at the same index after history changes.
        // Matching that positional id is not occurrence identity.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const threadId = 'codex-thread-positional'
        const canonical = store.sessions.getOrCreateSession(
            'canon-nfi-positional',
            { codexSessionId: threadId, path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-nfi-positional',
            { codexSessionId: threadId, path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const canonicalAt = 1_700_000_000_211
        const sourceAt = 1_700_000_000_311
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'canonical prompt' }
        }, `codex-desktop:${threadId}:0`, canonicalAt - 2_000)
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, `codex-desktop:${threadId}:1`, canonicalAt
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'canonical reply' }
        }, `codex-desktop:${threadId}:2`, canonicalAt + 1_000)
        for (let i = 0; i < 4; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `canon-positional-pad-${i}`, canonicalAt + 2_000 + i)
        }
        store.messages.addImportedMessage(duplicate.id, {
            role: 'user',
            content: { type: 'text', text: 'source prompt' }
        }, `codex-desktop:${threadId}:0`, sourceAt - 2_000)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, `codex-desktop:${threadId}:1`, sourceAt
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-nfi-positional', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: sourceAt,
            note: action,
            messageId: duplicateFooter.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            sourceAt + 1_000,
            `notify:${sourceAt}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(duplicate.id, 'default')?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(sourceAt, duplicateFooter.id))

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: [threadId] })
        })
        expect(response.status).toBe(200)
        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyMessageId ?? null).not.toBe(canonicalFooter.id)
        expect(merged?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(canonicalAt, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, `codex-desktop:${threadId}:2`)
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at: canonicalAt,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${canonicalAt}`)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(canonicalAt, canonicalFooter.id))
        expect(cache.getSession(canonical.id)?.lastNotify?.at).toBe(canonicalAt)
        expect(cache.getSession(canonical.id)?.blockedAck?.keys ?? [])
            .not.toContain(`notify:${canonicalAt}`)
        engine.stop()
        store.close()
    })

    it('does not bind a fresh post-merge dismissal onto a Codex positional survivor (#2998)', async () => {
        // Same positional collision as the discarded-dismissal case: source
        // footer B shares content and a thread index with answered canonical
        // footer A. After merge the projection must stay unbindable so a
        // fresh dismissal of B cannot write A's occurrence key. Restoring A
        // then has to show its badge.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const threadId = 'codex-thread-positional-fresh'
        const canonical = store.sessions.getOrCreateSession(
            'canon-nfi-positional-fresh',
            { codexSessionId: threadId, path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-nfi-positional-fresh',
            { codexSessionId: threadId, path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const canonicalAt = 1_700_000_000_221
        const sourceAt = 1_700_000_000_321
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'canonical prompt' }
        }, `codex-desktop:${threadId}:0`, canonicalAt - 2_000)
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, `codex-desktop:${threadId}:1`, canonicalAt
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'canonical reply' }
        }, `codex-desktop:${threadId}:2`, canonicalAt + 1_000)
        for (let i = 0; i < 4; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `canon-positional-fresh-pad-${i}`, canonicalAt + 2_000 + i)
        }
        store.messages.addImportedMessage(duplicate.id, {
            role: 'user',
            content: { type: 'text', text: 'source prompt' }
        }, `codex-desktop:${threadId}:0`, sourceAt - 2_000)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, `codex-desktop:${threadId}:1`, sourceAt
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-nfi-positional-fresh', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: sourceAt,
            note: action,
            messageId: duplicateFooter.id
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: [threadId] })
        })
        expect(response.status).toBe(200)
        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyMessageId ?? null).not.toBe(canonicalFooter.id)
        expect(merged?.lastNotifyAt).toBe(sourceAt)

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            sourceAt + 1_000,
            `notify:${sourceAt}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(canonicalAt, canonicalFooter.id))
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(sourceAt, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, `codex-desktop:${threadId}:2`)
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at: canonicalAt,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${canonicalAt}`)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(canonicalAt, canonicalFooter.id))
        expect(cache.getSession(canonical.id)?.lastNotify?.at).toBe(canonicalAt)
        expect(cache.getSession(canonical.id)?.blockedAck?.keys ?? [])
            .not.toContain(`notify:${canonicalAt}`)
        engine.stop()
        store.close()
    })

    it('does not bind a same-timestamp Codex positional merge dismissal onto the canonical footer (#2998)', async () => {
        // After a positional discard the merged projection is unbound. If both
        // footers share a timestamp, recovering that null id from the sole
        // surviving canonical row would bind a fresh dismissal to A.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const threadId = 'codex-thread-positional-same-at'
        const canonical = store.sessions.getOrCreateSession(
            'canon-nfi-positional-same-at',
            { codexSessionId: threadId, path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-nfi-positional-same-at',
            { codexSessionId: threadId, path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_231
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'canonical prompt' }
        }, `codex-desktop:${threadId}:0`, at - 2_000)
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, `codex-desktop:${threadId}:1`, at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'canonical reply' }
        }, `codex-desktop:${threadId}:2`, at + 1_000)
        for (let i = 0; i < 4; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `canon-positional-same-at-pad-${i}`, at + 2_000 + i)
        }
        store.messages.addImportedMessage(duplicate.id, {
            role: 'user',
            content: { type: 'text', text: 'source prompt' }
        }, `codex-desktop:${threadId}:0`, at - 2_000)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, `codex-desktop:${threadId}:1`, at
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-nfi-positional-same-at', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: duplicateFooter.id
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: [threadId] })
        })
        expect(response.status).toBe(200)
        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyMessageId ?? null).not.toBe(canonicalFooter.id)

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, `codex-desktop:${threadId}:2`)
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))
        expect(cache.getSession(canonical.id)?.lastNotify?.at).toBe(at)
        expect(cache.getSession(canonical.id)?.blockedAck?.keys ?? [])
            .not.toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('does not bind a projected footer to the answered canonical row after a pre-upgrade merge (#2998)', async () => {
        // Canonical keeps footer A plus the reply that answered it. Duplicate
        // footer B is identical and shares timestamps, so the merge deletes B
        // and leaves the projection on B. After upgrade A is the sole receipt
        // match. Dismissing projected B must not bind A: rewind past the
        // canonical reply would otherwise restore A already hidden.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-legacy-merge',
            { codexSessionId: 'codex-thread-legacy-merge', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-legacy-merge',
            { codexSessionId: 'codex-thread-legacy-merge', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_211
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `legacy-merge-pad-${i}`, at - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'canon-footer', at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'thanks, continuing' },
            meta: { sentFrom: 'webapp' }
        }, 'canon-reply', at + 1_000)
        store.messages.addImportedMessage(duplicate.id, footerContent, 'dup-footer', at)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-legacy-merge', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-legacy-merge'] })
        })
        expect(response.status).toBe(200)

        const surviving = store.messages.getAllMessages(canonical.id)
            .filter((row) => JSON.stringify(row.content).includes('AGENT_NOTIFY_SUMMARY'))
        expect(surviving).toHaveLength(1)
        expect(surviving[0]!.id).toBe(canonicalFooter.id)

        const merged = cache.refreshSession(canonical.id)
        expect(merged?.lastNotify?.status).toBe('blocked')
        expect(merged?.lastNotify?.at).toBe(at)
        // Pre-upgrade rows have no stored occurrence id. Merge also stamps a
        // clear boundary at now, so the monotonic last-notify write cannot
        // rewind that column; drop the id in place instead.
        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL WHERE id = ?').run(canonical.id)
        cache.refreshSession(canonical.id)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.lastNotifyMessageId ?? null)
            .toBeNull()

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 2_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, 'canon-reply')
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('keeps a remapped occurrence key aligned with the surviving row timestamp (#2998)', async () => {
        // Two untimestamped imports of the same local id can stamp different
        // createdAt values. When the source footer wins and the merge keeps
        // the canonical copy, remapping only the row id leaves rewind looking
        // for the surviving timestamp and missing the binding.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-nfi-stamp',
            { codexSessionId: 'codex-thread-nfi-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-nfi-stamp',
            { codexSessionId: 'codex-thread-nfi-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const canonicalAt = 1_700_000_000_221
        const sourceAt = canonicalAt + 5_000
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `nfi-stamp-pad-${i}`, canonicalAt - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'shared-footer', canonicalAt
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'thanks, continuing' },
            meta: { sentFrom: 'webapp' }
        }, 'canon-reply', canonicalAt + 1_000)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, 'shared-footer', sourceAt
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-nfi-stamp', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: sourceAt,
            note: action,
            messageId: duplicateFooter.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            sourceAt + 1_000,
            `notify:${sourceAt}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-nfi-stamp'] })
        })
        expect(response.status).toBe(200)

        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyAt).toBe(canonicalAt)
        expect(merged?.blockedAckKeys ?? []).toContain(`notify:${canonicalAt}`)
        expect(merged?.blockedAckKeys ?? [])
            .toContain(notifyFooterOccurrenceAckKey(canonicalAt, canonicalFooter.id))
        expect(merged?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(sourceAt, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, 'canon-reply')
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at: canonicalAt,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${canonicalAt}`)
        engine.stop()
        store.close()
    })

    it('keeps a legacy dismissal across an unchanged reimport (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_231
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-unchanged-reimport',
            title: 'Codex unchanged',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-unchanged-reimport:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footer }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const cache = engine['sessionCache'] as SessionCache
        const live = cache.refreshSession(sessionId!)
        expect(live?.lastNotify?.status).toBe('blocked')
        const notifyAt = live!.lastNotify!.at
        cache.setSessionBlockedAck(
            sessionId!,
            'handled out of band',
            notifyAt + 1_000,
            `notify:${notifyAt}`,
            live?.notifyUpdatedAt
        )
        const dismissed = store.sessions.getSessionByNamespace(sessionId!, 'default')
        expect(dismissed?.blockedAckKeys ?? []).toContain(`notify:${notifyAt}`)
        store.sessions.setSessionBlockedAck(sessionId!, {
            at: dismissed!.blockedAckAt ?? notifyAt,
            reason: dismissed!.blockedAckReason ?? 'handled out of band',
            keys: [`notify:${notifyAt}`]
        }, 'default')

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'unchanged', appended: 0 })
        expect(store.sessions.getSessionByNamespace(sessionId!, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${notifyAt}`)
        engine.stop()
        store.close()
    })

    it('does not bind a recovered dismissal when a later done footer is selected (#2998)', async () => {
        // Same pre-upgrade merge as the answered-A case, plus a `done` footer
        // after the canonical reply. Derivation then selects `done` rather
        // than nothing, so a guard that only fail-closes on an empty
        // derivation still binds receipt-matched A. Rewind past the reply
        // would restore A already hidden.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-legacy-merge-done',
            { codexSessionId: 'codex-thread-legacy-merge-done', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-legacy-merge-done',
            { codexSessionId: 'codex-thread-legacy-merge-done', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_241
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `legacy-merge-done-pad-${i}`, at - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'canon-footer-done', at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'thanks, continuing' },
            meta: { sentFrom: 'webapp' }
        }, 'canon-reply-done', at + 1_000)
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `All done.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'done'
                            })}`
                        }]
                    }
                }
            }
        }, 'canon-done-footer', at + 2_000)
        store.messages.addImportedMessage(duplicate.id, footerContent, 'dup-footer-done', at)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-legacy-merge-done', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-legacy-merge-done'] })
        })
        expect(response.status).toBe(200)

        const survivingBlocked = store.messages.getAllMessages(canonical.id)
            .find((row) => row.localId === 'canon-footer-done')
        expect(survivingBlocked?.id).toBe(canonicalFooter.id)

        cache.refreshSession(canonical.id)
        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL WHERE id = ?').run(canonical.id)
        // Keep the projected blocker on deleted B so recovery still names A.
        db.prepare(`UPDATE sessions SET last_notify_status = 'blocked', last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ? WHERE id = ?`)
            .run(at, action, at, canonical.id)
        cache.refreshSession(canonical.id)
        expect(cache.getSession(canonical.id)?.lastNotify?.status).toBe('blocked')
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.lastNotifyMessageId ?? null)
            .toBeNull()

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 3_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, 'canon-reply-done')
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('keeps a footer dismissal on the copied footer when a prompt shares its timestamp (#2998)', async () => {
        // Untimestamped source import stamps the prompt and its dismissed
        // footer with one createdAt. The prompt deduplicates; the footer is
        // copied. Remapping notify:<at> from the prompt's surviving stamp
        // moves the visible key off the footer the operator dismissed.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-prompt-stamp',
            { codexSessionId: 'codex-thread-prompt-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-prompt-stamp',
            { codexSessionId: 'codex-thread-prompt-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const canonicalPromptAt = 1_700_000_000_251
        const sourceAt = canonicalPromptAt + 5_000
        const action = 'Waiting on acme/app#42'
        const promptContent = {
            role: 'user' as const,
            content: { type: 'text' as const, text: 'run the tests' },
            meta: { sentFrom: 'webapp' as const }
        }
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `prompt-stamp-pad-${i}`, canonicalPromptAt - 10_000)
        }
        store.messages.addImportedMessage(canonical.id, promptContent, 'shared-prompt', canonicalPromptAt)
        store.messages.addImportedMessage(duplicate.id, promptContent, 'shared-prompt', sourceAt)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, 'dup-footer-prompt-stamp', sourceAt
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-prompt-stamp', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: sourceAt,
            note: action,
            messageId: duplicateFooter.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            sourceAt + 1_000,
            `notify:${sourceAt}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-prompt-stamp'] })
        })
        expect(response.status).toBe(200)

        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyAt).toBe(sourceAt)
        expect(merged?.blockedAckKeys ?? []).toContain(`notify:${sourceAt}`)
        expect(merged?.blockedAckKeys ?? []).not.toContain(`notify:${canonicalPromptAt}`)
        engine.stop()
        store.close()
    })

    it('keeps a legacy dismissal when reimport appends unrelated output (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_261
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-append-unrelated',
            title: 'Codex append unrelated',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-append-unrelated:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footer }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const cache = engine['sessionCache'] as SessionCache
        const live = cache.refreshSession(sessionId!)
        expect(live?.lastNotify?.status).toBe('blocked')
        const notifyAt = live!.lastNotify!.at
        cache.setSessionBlockedAck(
            sessionId!,
            'handled out of band',
            notifyAt + 1_000,
            `notify:${notifyAt}`,
            live?.notifyUpdatedAt
        )
        const dismissed = store.sessions.getSessionByNamespace(sessionId!, 'default')
        expect(dismissed?.blockedAckKeys ?? []).toContain(`notify:${notifyAt}`)
        store.sessions.setSessionBlockedAck(sessionId!, {
            at: dismissed!.blockedAckAt ?? notifyAt,
            reason: dismissed!.blockedAckReason ?? 'handled out of band',
            keys: [`notify:${notifyAt}`]
        }, 'default')

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript: {
                ...transcript,
                modifiedAt: at + 1_000,
                messages: [
                    ...transcript.messages,
                    {
                        id: 'codex-desktop:codex-append-unrelated:1',
                        createdAt: at + 1_000,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: 'still working' }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            },
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'updated', appended: 1 })
        expect(store.sessions.getSessionByNamespace(sessionId!, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${notifyAt}`)
        engine.stop()
        store.close()
    })

    it('does not rebind a missing persisted footer to a different eligible row (#2998)', async () => {
        // Merge can keep B's row id on the projection after discarding B as a
        // content duplicate of canonical A with a different local id. If A
        // shares B's receipt time and is still eligible, recovery must not
        // treat the missing stored id as a license to bind A.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-missing-persist',
            { codexSessionId: 'codex-thread-missing-persist', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-missing-persist',
            { codexSessionId: 'codex-thread-missing-persist', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_271
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `missing-persist-pad-${i}`, at - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'canon-footer-eligible', at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `All done.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'done'
                            })}`
                        }]
                    }
                }
            }
        }, 'canon-done-eligible', at + 2_000)
        const duplicateFooter = store.messages.addImportedMessage(
            duplicate.id, footerContent, 'dup-footer-eligible', at
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-missing-persist', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at,
            messageId: duplicateFooter.id
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-missing-persist'] })
        })
        expect(response.status).toBe(200)

        expect(store.messages.getMessageById(canonical.id, duplicateFooter.id)).toBeNull()
        expect(store.messages.getMessageById(canonical.id, canonicalFooter.id)?.id)
            .toBe(canonicalFooter.id)

        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare(`UPDATE sessions SET last_notify_status = 'blocked', last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ?, last_notify_message_id = ? WHERE id = ?`)
            .run(at, action, at, duplicateFooter.id, canonical.id)
        cache.refreshSession(canonical.id)
        expect(cache.getSession(canonical.id)?.lastNotify?.status).toBe('blocked')
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.lastNotifyMessageId)
            .toBe(duplicateFooter.id)

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 3_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))
        engine.stop()
        store.close()
    })

    it('keeps a copied winning footer dismissal when an earlier footer shares its timestamp (#2998)', async () => {
        // Untimestamped source import stamps earlier footer A and dismissed
        // winning footer B with one createdAt. A deduplicates against a
        // canonical copy with a different stamp; B is copied. Remapping B's
        // visible notify key from A's surviving timestamp reopens B.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-footer-stamp',
            { codexSessionId: 'codex-thread-footer-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-footer-stamp',
            { codexSessionId: 'codex-thread-footer-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const canonicalAt = 1_700_000_000_281
        const sourceAt = canonicalAt + 5_000
        const actionA = 'Waiting on acme/app#41'
        const actionB = 'Waiting on acme/app#42'
        const footerA = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck A.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action: actionA
                            })}`
                        }]
                    }
                }
            }
        }
        const footerB = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck B.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action: actionB
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `footer-stamp-pad-${i}`, canonicalAt - 10_000)
        }
        store.messages.addImportedMessage(canonical.id, footerA, 'shared-footer-a', canonicalAt)
        store.messages.addImportedMessage(canonical.id, {
            role: 'user',
            content: { type: 'text', text: 'thanks, continuing' },
            meta: { sentFrom: 'webapp' }
        }, 'canon-reply-footer-stamp', canonicalAt + 1_000)
        store.messages.addImportedMessage(duplicate.id, footerA, 'shared-footer-a', sourceAt)
        const duplicateFooterB = store.messages.addImportedMessage(
            duplicate.id, footerB, 'dup-footer-b', sourceAt
        ).message
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-footer-stamp', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: sourceAt,
            note: actionB,
            messageId: duplicateFooterB.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            sourceAt + 1_000,
            `notify:${sourceAt}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-footer-stamp'] })
        })
        expect(response.status).toBe(200)

        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyAt).toBe(sourceAt)
        expect(merged?.lastNotifyNote).toBe(actionB)
        expect(merged?.blockedAckKeys ?? []).toContain(`notify:${sourceAt}`)
        expect(merged?.blockedAckKeys ?? []).not.toContain(`notify:${canonicalAt}`)
        engine.stop()
        store.close()
    })

    it('keeps a legacy dismissal when reimport appends an older footer (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_291
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const olderFooter = 'Older wait.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#7' })
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-append-older-footer',
            title: 'Codex append older footer',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-append-older-footer:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footer }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const cache = engine['sessionCache'] as SessionCache
        const live = cache.refreshSession(sessionId!)
        expect(live?.lastNotify?.status).toBe('blocked')
        const notifyAt = live!.lastNotify!.at
        cache.setSessionBlockedAck(
            sessionId!,
            'handled out of band',
            notifyAt + 1_000,
            `notify:${notifyAt}`,
            live?.notifyUpdatedAt
        )
        const dismissed = store.sessions.getSessionByNamespace(sessionId!, 'default')
        expect(dismissed?.blockedAckKeys ?? []).toContain(`notify:${notifyAt}`)
        store.sessions.setSessionBlockedAck(sessionId!, {
            at: dismissed!.blockedAckAt ?? notifyAt,
            reason: dismissed!.blockedAckReason ?? 'handled out of band',
            keys: [`notify:${notifyAt}`]
        }, 'default')

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript: {
                ...transcript,
                modifiedAt: at + 1_000,
                messages: [
                    ...transcript.messages,
                    {
                        id: 'codex-desktop:codex-append-older-footer:1',
                        createdAt: at - 5_000,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: olderFooter }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            },
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'updated', appended: 1 })
        expect(store.sessions.getSessionByNamespace(sessionId!, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${notifyAt}`)
        expect(cache.refreshSession(sessionId!)?.lastNotify?.at).toBe(notifyAt)
        engine.stop()
        store.close()
    })

    it('does not let an older source dismissal hide a remapped merge winner (#2998)', async () => {
        // Source dismissed A at T1, then B at T2 wins the merge. B
        // deduplicates to a canonical copy at T1, so the projected winner
        // lands on T1. Transferring A's unchanged notify:T1 would hide B.
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-winner-stamp',
            { codexSessionId: 'codex-thread-winner-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-winner-stamp',
            { codexSessionId: 'codex-thread-winner-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const atA = 1_700_000_000_301
        const atB = atA + 5_000
        const actionA = 'Waiting on acme/app#41'
        const actionB = 'Waiting on acme/app#42'
        const footer = (action: string, prose: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `${prose}\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `winner-stamp-pad-${i}`, atA - 10_000)
        }
        store.messages.addImportedMessage(canonical.id, footer(actionB, 'Stuck B'), 'shared-footer-b', atA)
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `All done.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'done'
                            })}`
                        }]
                    }
                }
            }
        }, 'canon-done-winner-stamp', atA + 1_000)
        const sourceFooterA = store.messages.addImportedMessage(
            duplicate.id, footer(actionA, 'Stuck A'), 'dup-footer-a', atA
        ).message
        store.messages.addImportedMessage(duplicate.id, footer(actionB, 'Stuck B'), 'shared-footer-b', atB)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-winner-stamp', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: atA,
            note: actionA,
            messageId: sourceFooterA.id
        })
        cache.setSessionBlockedAck(
            duplicate.id,
            'handled out of band',
            atA + 1_000,
            `notify:${atA}`,
            cache.getSession(duplicate.id)?.notifyUpdatedAt
        )
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: atB,
            note: actionB
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-winner-stamp'] })
        })
        expect(response.status).toBe(200)

        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyNote).toBe(actionB)
        expect(merged?.lastNotifyAt).toBe(atA)
        expect(merged?.blockedAckKeys ?? []).not.toContain(`notify:${atA}`)
        engine.stop()
        store.close()
    })

    it('does not bind an upgraded dismissal to an eligible sibling when derivation selects done (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-eligible-sibling',
            { codexSessionId: 'codex-thread-eligible-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-eligible-sibling',
            { codexSessionId: 'codex-thread-eligible-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_311
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `eligible-sibling-pad-${i}`, at - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'canon-footer-eligible-sibling', at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `All done.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'done'
                            })}`
                        }]
                    }
                }
            }
        }, 'canon-done-eligible-sibling', at + 2_000)
        store.messages.addImportedMessage(duplicate.id, footerContent, 'dup-footer-eligible-sibling', at)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-eligible-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-eligible-sibling'] })
        })
        expect(response.status).toBe(200)

        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL, last_notify_status = ?, last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ? WHERE id = ?')
            .run('blocked', at, action, at, canonical.id)
        cache.refreshSession(canonical.id)
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.lastNotifyMessageId ?? null)
            .toBeNull()

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 3_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))
        engine.stop()
        store.close()
    })

    it('restores the derived blocker when reimport replay projects a same-at done footer (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_321
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const doneFooter = 'All done.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'done' })
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-same-at-done-replay',
            title: 'Codex same-at done replay',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-same-at-done-replay:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footer }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE messages SET received_at = ? WHERE session_id = ?').run(at + 5_000, sessionId)
        const cache = engine['sessionCache'] as SessionCache
        cache.setSessionLastNotify(sessionId!, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            receivedAt: at + 5_000
        })
        const live = cache.refreshSession(sessionId!)
        expect(live?.lastNotify?.status).toBe('blocked')

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript: {
                ...transcript,
                modifiedAt: at + 1_000,
                messages: [
                    ...transcript.messages,
                    {
                        id: 'codex-desktop:codex-same-at-done-replay:1',
                        createdAt: at,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: doneFooter }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            },
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'updated', appended: 1 })
        expect(cache.refreshSession(sessionId!)?.lastNotify?.status).toBe('blocked')
        engine.stop()
        store.close()
    })

    it('does not let a legacy source dismissal hide a remapped merge winner (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-legacy-winner-stamp',
            { codexSessionId: 'codex-thread-legacy-winner-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-legacy-winner-stamp',
            { codexSessionId: 'codex-thread-legacy-winner-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const atA = 1_700_000_000_331
        const atB = atA + 5_000
        const actionA = 'Waiting on acme/app#41'
        const actionB = 'Waiting on acme/app#42'
        const footer = (action: string, prose: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `${prose}\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `legacy-winner-stamp-pad-${i}`, atA - 10_000)
        }
        store.messages.addImportedMessage(canonical.id, footer(actionB, 'Stuck B'), 'shared-footer-b-legacy', atA)
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `All done.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'done'
                            })}`
                        }]
                    }
                }
            }
        }, 'canon-done-legacy-winner-stamp', atA + 1_000)
        store.messages.addImportedMessage(duplicate.id, footer(actionA, 'Stuck A'), 'dup-footer-a-legacy', atA)
        store.messages.addImportedMessage(duplicate.id, footer(actionB, 'Stuck B'), 'shared-footer-b-legacy', atB)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-legacy-winner-stamp', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: atA,
            note: actionA
        })
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: atA + 1_000,
            reason: 'handled out of band',
            keys: [`notify:${atA}`]
        }, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: atB,
            note: actionB
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-legacy-winner-stamp'] })
        })
        expect(response.status).toBe(200)

        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyNote).toBe(actionB)
        expect(merged?.lastNotifyAt).toBe(atA)
        expect(merged?.blockedAckKeys ?? []).not.toContain(`notify:${atA}`)
        expect(merged?.blockedAckAt ?? null).toBeNull()
        expect(merged?.blockedAckKeys ?? null).toBeNull()
        engine.stop()
        store.close()
    })

    it('does not bind a recovered dismissal when a same-at blocked sibling wins derivation (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-same-at-blocked-sibling',
            { codexSessionId: 'codex-thread-same-at-blocked-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-same-at-blocked-sibling',
            { codexSessionId: 'codex-thread-same-at-blocked-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_361
        const actionB = 'Waiting on acme/app#42'
        const actionC = 'Waiting on acme/app#43'
        const footer = (action: string, prose: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `${prose}\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `same-at-blocked-pad-${i}`, at - 10_000)
        }
        const canonicalFooterA = store.messages.addImportedMessage(
            canonical.id, footer(actionB, 'Stuck B'), 'canon-footer-a-same-at', at
        ).message
        store.messages.addImportedMessage(
            canonical.id, footer(actionC, 'Stuck C'), 'canon-footer-c-same-at', at
        )
        store.messages.addImportedMessage(duplicate.id, footer(actionB, 'Stuck B'), 'dup-footer-b-same-at', at)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('canon-same-at-blocked-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(canonical.id, {
            status: 'blocked',
            at,
            note: actionC
        })
        cache.setSessionBlockedAck(
            canonical.id,
            'handled C',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        cache.getOrCreateSession('dup-same-at-blocked-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: actionB,
            receivedAt: at
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-same-at-blocked-sibling'] })
        })
        expect(response.status).toBe(200)

        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL, last_notify_status = ?, last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ? WHERE id = ?')
            .run('blocked', at, actionB, at, canonical.id)
        cache.refreshSession(canonical.id)

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 2_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooterA.id))
        engine.stop()
        store.close()
    })

    it('does not restore a remapped winner dismissal onto a different derived footer (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_371
        const actionA = 'Waiting on acme/app#41'
        const actionB = 'Waiting on acme/app#42'
        const footerA = `Stuck A.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
            version: 1,
            status: 'blocked',
            action: actionA
        })}`
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-reimport-derived-split',
            title: 'Codex reimport derived split',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-reimport-derived-split:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footerA }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE messages SET received_at = ? WHERE session_id = ?').run(at + 5_000, sessionId)
        const footerB = store.messages.addImportedMessage(sessionId!, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck B.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action: actionB
                            })}`
                        }]
                    }
                }
            }
        }, 'codex-desktop:codex-reimport-derived-split:b', at).message
        db.prepare('UPDATE messages SET received_at = ? WHERE id = ?').run(at + 1_000, footerB.id)
        const cache = engine['sessionCache'] as SessionCache
        cache.setSessionLastNotify(sessionId!, {
            status: 'blocked',
            at,
            note: actionB,
            receivedAt: at + 1_000,
            messageId: footerB.id
        })
        cache.setSessionBlockedAck(
            sessionId!,
            'handled B',
            at + 6_000,
            `notify:${at}`,
            cache.getSession(sessionId!)?.notifyUpdatedAt
        )
        const derivedBefore = store.messages.getAllMessages(sessionId!)
        expect(derivedBefore.some((row) => row.id === footerB.id)).toBe(true)

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript: {
                ...transcript,
                modifiedAt: at + 7_000,
                messages: [
                    ...transcript.messages,
                    {
                        id: 'codex-desktop:codex-reimport-derived-split:b',
                        createdAt: at,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: {
                                        content: [{
                                            type: 'text' as const,
                                            text: `Stuck B.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                                version: 1,
                                                status: 'blocked',
                                                action: actionB
                                            })}`
                                        }]
                                    }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    },
                    {
                        id: 'codex-desktop:codex-reimport-derived-split:1',
                        createdAt: at + 7_000,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: 'unrelated output' }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            },
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'updated', appended: 1 })
        const after = store.sessions.getSessionByNamespace(sessionId!, 'default')
        expect(after?.lastNotifyNote).toBe(actionA)
        expect(after?.blockedAckKeys ?? []).not.toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('does not bind a recovered dismissal when a later blocked sibling wins derivation (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-later-blocked-sibling',
            { codexSessionId: 'codex-thread-later-blocked-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-later-blocked-sibling',
            { codexSessionId: 'codex-thread-later-blocked-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_341
        const actionB = 'Waiting on acme/app#42'
        const actionC = 'Waiting on acme/app#43'
        const footer = (action: string, prose: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `${prose}\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `later-blocked-pad-${i}`, at - 10_000)
        }
        const canonicalFooterA = store.messages.addImportedMessage(
            canonical.id, footer(actionB, 'Stuck B'), 'canon-footer-a-sibling', at
        ).message
        store.messages.addImportedMessage(
            canonical.id, footer(actionC, 'Stuck C'), 'canon-footer-c-sibling', at + 2_000
        )
        store.messages.addImportedMessage(duplicate.id, footer(actionB, 'Stuck B'), 'dup-footer-b-sibling', at)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('canon-later-blocked-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(canonical.id, {
            status: 'blocked',
            at: at + 2_000,
            note: actionC
        })
        cache.setSessionBlockedAck(
            canonical.id,
            'handled C',
            at + 3_000,
            `notify:${at + 2_000}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        cache.getOrCreateSession('dup-later-blocked-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: actionB,
            receivedAt: at
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-later-blocked-sibling'] })
        })
        expect(response.status).toBe(200)

        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL, last_notify_status = ?, last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ? WHERE id = ?')
            .run('blocked', at, actionB, at, canonical.id)
        cache.refreshSession(canonical.id)

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 4_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooterA.id))
        engine.stop()
        store.close()
    })

    it('keeps a legacy dismissal when reimport replays a same-at footer with an earlier receipt (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_351
        const action = 'Waiting on acme/app#42'
        const footer = `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
            version: 1,
            status: 'blocked',
            action
        })}`
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-same-at-earlier-receipt',
            title: 'Codex same-at earlier receipt',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-same-at-earlier-receipt:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footer }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE messages SET received_at = ? WHERE session_id = ?').run(at + 5_000, sessionId)
        const cache = engine['sessionCache'] as SessionCache
        cache.setSessionLastNotify(sessionId!, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at + 5_000
        })
        cache.setSessionBlockedAck(
            sessionId!,
            'handled out of band',
            at + 6_000,
            `notify:${at}`,
            cache.getSession(sessionId!)?.notifyUpdatedAt
        )
        store.sessions.setSessionBlockedAck(sessionId!, {
            at: at + 6_000,
            reason: 'handled out of band',
            keys: [`notify:${at}`]
        }, 'default')

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript: {
                ...transcript,
                modifiedAt: at + 1_000,
                messages: [
                    ...transcript.messages,
                    {
                        id: 'codex-desktop:codex-same-at-earlier-receipt:1',
                        createdAt: at,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: footer }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            },
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'updated', appended: 1 })
        expect(cache.refreshSession(sessionId!)?.lastNotify?.status).toBe('blocked')
        expect(store.sessions.getSessionByNamespace(sessionId!, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('does not bind a recovered dismissal when the retained sibling also wins derivation (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-derived-sibling',
            { codexSessionId: 'codex-thread-derived-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-derived-sibling',
            { codexSessionId: 'codex-thread-derived-sibling', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const at = 1_700_000_000_381
        const action = 'Waiting on acme/app#42'
        const footerContent = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `derived-sibling-pad-${i}`, at - 10_000)
        }
        const canonicalFooter = store.messages.addImportedMessage(
            canonical.id, footerContent, 'canon-footer-derived-sibling', at
        ).message
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: 'trailing' }] } }
            }
        }, 'canon-trailing-derived-sibling', at + 1_000)
        store.messages.addImportedMessage(duplicate.id, footerContent, 'dup-footer-derived-sibling', at)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('canon-derived-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: canonicalFooter.id
        })
        // Old-hub dismissal: timestamp key only, no occurrence binding.
        store.sessions.setSessionBlockedAck(canonical.id, {
            at: at + 1_000,
            reason: 'handled A',
            keys: [`notify:${at}`]
        }, 'default')
        cache.getOrCreateSession('dup-derived-sibling', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at
        })

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-derived-sibling'] })
        })
        expect(response.status).toBe(200)

        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL, last_notify_status = ?, last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ? WHERE id = ?')
            .run('blocked', at, action, at, canonical.id)
        store.sessions.clearSessionBlockedAck(canonical.id, 'default')
        cache.refreshSession(canonical.id)

        cache.setSessionBlockedAck(
            canonical.id,
            'handled out of band',
            at + 2_000,
            `notify:${at}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const dismissedKeys = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        expect(dismissedKeys).toContain(`notify:${at}`)
        expect(dismissedKeys).not.toContain(notifyFooterOccurrenceAckKey(at, canonicalFooter.id))

        store.messages.truncateMessagesFromLocalId(canonical.id, 'canon-trailing-derived-sibling')
        cache.replaceNotifyAfterTruncate(canonical.id, {
            status: 'blocked',
            at,
            note: action,
            messageId: canonicalFooter.id
        })
        expect(store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('does not skip reimport reconciliation for a different legacy footer (#2998)', async () => {
        const { importLocalTranscript } = await import('../web/routes/localSessions/importLocalTranscript')
        const { CODEX_LOCAL_SESSION_SOURCE } = await import('../web/routes/localSessions/sources')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const at = 1_700_000_000_391
        const actionA = 'Waiting on acme/app#41'
        const actionB = 'Waiting on acme/app#42'
        const footerA = `Stuck A.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
            version: 1,
            status: 'blocked',
            action: actionA
        })}`
        const footerB = `Stuck B.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
            version: 1,
            status: 'blocked',
            action: actionB
        })}`
        const transcript = {
            flavor: 'codex' as const,
            id: 'codex-reimport-legacy-null-id',
            title: 'Codex reimport legacy null id',
            lastUserMessage: 'run the tests',
            cwd: '/tmp/project',
            file: '/tmp/thread.jsonl',
            modifiedAt: at,
            messages: [{
                id: 'codex-desktop:codex-reimport-legacy-null-id:0',
                createdAt: at,
                content: {
                    role: 'agent' as const,
                    content: {
                        type: 'output' as const,
                        data: {
                            type: 'assistant',
                            message: { content: [{ type: 'text' as const, text: footerA }] }
                        }
                    },
                    meta: { sentFrom: 'cli' as const }
                }
            }]
        }
        const machine = {
            id: 'm-1',
            namespace: 'default',
            seq: 1,
            createdAt: 1,
            updatedAt: 1,
            active: true,
            activeAt: 1,
            metadata: { host: 'm-1.local', platform: 'darwin', happyCliVersion: 'test', workspaceRoots: ['/tmp/project'] },
            metadataVersion: 1,
            runnerState: null,
            runnerStateVersion: 1,
            health: null
        }
        const first = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript,
            machine: machine as never
        })
        expect(first.action).toBe('created')
        const sessionId = first.hapiSessionId
        expect(sessionId).toBeTruthy()
        const db = (store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE messages SET received_at = ? WHERE session_id = ?').run(at + 5_000, sessionId)
        store.messages.addImportedMessage(sessionId!, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: { content: [{ type: 'text', text: footerB }] }
                }
            }
        }, 'codex-desktop:codex-reimport-legacy-null-id:b', at)
        db.prepare('UPDATE messages SET received_at = ? WHERE local_id = ?').run(at + 1_000, 'codex-desktop:codex-reimport-legacy-null-id:b')
        db.prepare('UPDATE sessions SET last_notify_message_id = NULL, last_notify_status = ?, last_notify_at = ?, last_notify_note = ?, last_notify_received_at = ? WHERE id = ?')
            .run('blocked', at, actionB, at + 1_000, sessionId)
        const cache = engine['sessionCache'] as SessionCache
        cache.refreshSession(sessionId!)
        cache.setSessionBlockedAck(
            sessionId!,
            'handled B',
            at + 6_000,
            `notify:${at}`,
            cache.getSession(sessionId!)?.notifyUpdatedAt
        )
        store.sessions.setSessionBlockedAck(sessionId!, {
            at: at + 6_000,
            reason: 'handled B',
            keys: [`notify:${at}`]
        }, 'default')

        const second = await importLocalTranscript({
            store,
            engine,
            namespace: 'default',
            source: CODEX_LOCAL_SESSION_SOURCE,
            transcript: {
                ...transcript,
                modifiedAt: at + 7_000,
                messages: [
                    ...transcript.messages,
                    {
                        id: 'codex-desktop:codex-reimport-legacy-null-id:b',
                        createdAt: at,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: footerB }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    },
                    {
                        id: 'codex-desktop:codex-reimport-legacy-null-id:1',
                        createdAt: at + 7_000,
                        content: {
                            role: 'agent' as const,
                            content: {
                                type: 'output' as const,
                                data: {
                                    type: 'assistant',
                                    message: { content: [{ type: 'text' as const, text: 'unrelated output' }] }
                                }
                            },
                            meta: { sentFrom: 'cli' as const }
                        }
                    }
                ]
            },
            machine: machine as never
        })
        expect(second).toMatchObject({ action: 'updated', appended: 1 })
        const after = cache.refreshSession(sessionId!)
        expect(after?.lastNotify?.note).toBe(actionA)
        expect(store.sessions.getSessionByNamespace(sessionId!, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('does not adopt an incoming row onto an ambiguous legacy projection without a new revision (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_401
        const action = 'Waiting on acme/app#42'
        const session = cache.getOrCreateSession(
            'notify-ack-ambiguous-adopt',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        }
        store.messages.addMessage(session.id, footerMessage, 'footer-a', undefined, at, at)
        store.messages.addMessage(session.id, footerMessage, 'footer-b', undefined, at, at)
        store.sessions.setSessionLastNotify(
            session.id,
            { status: 'blocked', at, note: action, receivedAt: at },
            'default'
        )
        cache.refreshSession(session.id)
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const openedRevision = cache.getSession(session.id)?.notifyUpdatedAt
        const incoming = store.messages.addMessage(
            session.id, footerMessage, 'footer-c', undefined, at, at + 5
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: action,
            receivedAt: at + 5,
            messageId: incoming.id
        }, { excludeMessageId: incoming.id })
        expect(cache.getSession(session.id)?.notifyUpdatedAt).not.toBe(openedRevision)
        expect(() => cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 2_000,
            `notify:${at}`,
            openedRevision
        )).toThrow(BlockedAckStaleProjectionError)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(notifyFooterOccurrenceAckKey(at, incoming.id))
    })

    it('does not remap an unbound same-timestamp source dismissal onto a merge winner (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-unbound-winner-stamp',
            { codexSessionId: 'codex-thread-unbound-winner-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-unbound-winner-stamp',
            { codexSessionId: 'codex-thread-unbound-winner-stamp', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const atB = 1_700_000_000_411
        const atA = atB + 10_000
        const actionA = 'Waiting on acme/app#41'
        const actionB = 'Waiting on acme/app#42'
        const footer = (action: string, prose: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `${prose}\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        for (let i = 0; i < 6; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `unbound-winner-stamp-pad-${i}`, atB - 10_000)
        }
        store.messages.addImportedMessage(canonical.id, footer(actionB, 'Stuck B'), 'shared-footer-b-unbound', atB)
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `All done.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'done'
                            })}`
                        }]
                    }
                }
            }
        }, 'canon-done-unbound-winner-stamp', atB + 1_000)
        store.messages.addImportedMessage(duplicate.id, footer(actionA, 'Stuck A'), 'dup-footer-a-unbound', atA)
        store.messages.addImportedMessage(duplicate.id, footer(actionB, 'Stuck B'), 'shared-footer-b-unbound', atA)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession('dup-unbound-winner-stamp', { path: '/tmp', host: 'h' }, null, 'default')
        cache.setSessionLastNotify(duplicate.id, {
            status: 'blocked',
            at: atA,
            note: actionB
        })
        store.sessions.setSessionBlockedAck(duplicate.id, {
            at: atA + 1_000,
            reason: 'handled A',
            keys: [`notify:${atA}`]
        }, 'default')

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))
        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-unbound-winner-stamp'] })
        })
        expect(response.status).toBe(200)

        const merged = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(merged?.lastNotifyNote).toBe(actionB)
        expect(merged?.lastNotifyAt).toBe(atB)
        expect(merged?.blockedAckKeys ?? []).not.toContain(`notify:${atB}`)
        expect(cache.refreshSession(canonical.id)?.blockedAck).toBeFalsy()
        engine.stop()
        store.close()
    })

    it('keeps a dismissed Claude footer dismissed when the same native uuid is replayed (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'claude-footer-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_421
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const content = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid: 'claude-footer-uuid-1',
                    message: { content: [{ type: 'text', text: footer }] }
                }
            }
        }
        const first = store.messages.addMessage(session.id, content, undefined, null, at, at)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: first.id,
                seq: first.seq,
                localId: first.localId,
                content: first.content,
                createdAt: first.createdAt,
                receivedAt: first.receivedAt,
                invokedAt: first.invokedAt
            }
        })
        const cache = engine['sessionCache'] as SessionCache
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)

        const replay = store.messages.addMessage(session.id, content, undefined, null, at, at + 2_000)
        expect(replay.id).not.toBe(first.id)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: replay.id,
                seq: replay.seq,
                localId: replay.localId,
                content: replay.content,
                createdAt: replay.createdAt,
                receivedAt: replay.receivedAt,
                invokedAt: replay.invokedAt
            }
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        expect(cache.getSession(session.id)?.blockedAck).toBeTruthy()
        engine.stop()
        store.close()
    })

    it('does not rescan the full transcript while replaying an over-cap untimestamped import (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession(
            'notify-ack-import-over-cap-no-full-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_501
        const footerMessage = (status: string, action?: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Turn.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status,
                                ...(action ? { action } : {})
                            })}`
                        }]
                    }
                }
            }
        })
        const rows = []
        for (let i = 0; i < 70; i += 1) {
            const blocked = i % 2 === 1
            rows.push(store.messages.addMessage(
                session.id,
                footerMessage(blocked ? 'blocked' : 'done', blocked ? `Waiting on acme/app#${i}` : undefined),
                `import-row-${i}`,
                undefined,
                at,
                at
            ))
        }
        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        for (const [i, row] of rows.entries()) {
            const blocked = i % 2 === 1
            cache.setSessionLastNotify(session.id, {
                status: blocked ? 'blocked' : 'done',
                at,
                note: blocked ? `Waiting on acme/app#${i}` : null,
                receivedAt: row.receivedAt,
                messageId: row.id,
                ...(blocked
                    ? { sourceKey: notifyFooterSourceKey({ action: `Waiting on acme/app#${i}` }) }
                    : {})
            }, { excludeMessageId: row.id })
        }
        expect(fullScans).toBe(0)
        store.close()
    })

    it('keeps a dismissed Claude footer dismissed when rewind retains both native-uuid copies (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'claude-footer-replay-rewind',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_511
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const content = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid: 'claude-footer-uuid-rewind',
                    message: { content: [{ type: 'text', text: footer }] }
                }
            }
        }
        const first = store.messages.addMessage(session.id, content, undefined, null, at, at)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: first.id,
                seq: first.seq,
                localId: first.localId,
                content: first.content,
                createdAt: first.createdAt,
                receivedAt: first.receivedAt,
                invokedAt: first.invokedAt
            }
        })
        const cache = engine['sessionCache'] as SessionCache
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const replay = store.messages.addMessage(session.id, content, undefined, null, at, at + 2_000)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: replay.id,
                seq: replay.seq,
                localId: replay.localId,
                content: replay.content,
                createdAt: replay.createdAt,
                receivedAt: replay.receivedAt,
                invokedAt: replay.invokedAt
            }
        })
        store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'later turn' } },
            'later-turn',
            undefined,
            at + 3_000,
            at + 3_000
        )
        store.messages.truncateMessagesFromLocalId(session.id, 'later-turn')
        const derived = deriveNotifyStateFromMessages(store.messages.getAllMessages(session.id))
        expect(derived.signal?.messageId).toBe(replay.id)
        cache.replaceNotifyAfterTruncate(
            session.id,
            derived.signal,
            derived.boundaryAt ?? 0,
            derived.authorCutoff
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        expect(cache.getSession(session.id)?.blockedAck).toBeTruthy()
        engine.stop()
        store.close()
    })

    it('keeps a post-replay Claude dismissal bound to the original row a rewind retains (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'claude-footer-replay-dismiss-original',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_561
        const footer = 'Stuck.\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#42' })
        const content = {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid: 'claude-footer-uuid-original',
                    message: { content: [{ type: 'text', text: footer }] }
                }
            }
        }
        const first = store.messages.addMessage(session.id, content, undefined, null, at, at)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: first.id,
                seq: first.seq,
                localId: first.localId,
                content: first.content,
                createdAt: first.createdAt,
                receivedAt: first.receivedAt,
                invokedAt: first.invokedAt
            }
        })
        const replay = store.messages.addMessage(session.id, content, undefined, null, at, at + 2_000)
        engine.handleRealtimeEvent({
            type: 'message-received',
            sessionId: session.id,
            message: {
                id: replay.id,
                seq: replay.seq,
                localId: replay.localId,
                content: replay.content,
                createdAt: replay.createdAt,
                receivedAt: replay.receivedAt,
                invokedAt: replay.invokedAt
            }
        })
        const cache = engine['sessionCache'] as SessionCache
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 3_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`nfi:${at}:${first.id}`)
        ;(store as unknown as { db: { run: (sql: string, ...params: unknown[]) => unknown } }).db.run(
            'DELETE FROM messages WHERE id = ?',
            replay.id
        )
        const derived = deriveNotifyStateFromMessages(store.messages.getAllMessages(session.id))
        expect(derived.signal?.messageId).toBe(first.id)
        cache.replaceNotifyAfterTruncate(
            session.id,
            derived.signal,
            derived.boundaryAt ?? 0,
            derived.authorCutoff
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        expect(cache.getSession(session.id)?.blockedAck).toBeTruthy()
        engine.stop()
        store.close()
    })

    it('does not publish a restored footer until its dismissal correction commits (#2998)', () => {
        const events: SyncEvent[] = []
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (event: SyncEvent) => { events.push(event) } } as EventPublisher)
        const at = 1_700_000_000_521
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-atomic',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        events.length = 0
        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            messageId: messageA.id
        })
        expect(events.filter((event) => event.type === 'session-updated')).toHaveLength(1)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        store.close()
    })

    it('rolls back a restored footer when the dismissal correction cannot commit (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_522
        const session = cache.getOrCreateSession(
            'notify-ack-rewind-rollback',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const realClear = store.sessions.clearSessionBlockedAck.bind(store.sessions)
        const realSet = store.sessions.setSessionBlockedAck.bind(store.sessions)
        store.sessions.clearSessionBlockedAck = () => false
        store.sessions.setSessionBlockedAck = () => false
        store.messages.truncateMessagesFromLocalId(session.id, 'footer-b')
        expect(() => cache.replaceNotifyAfterTruncate(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            messageId: messageA.id
        })).toThrow()
        store.sessions.clearSessionBlockedAck = realClear
        store.sessions.setSessionBlockedAck = realSet
        const stored = store.sessions.getSessionByNamespace(session.id, 'default')
        expect(stored?.lastNotifyNote).toBe('Waiting on acme/app#99')
        expect(stored?.blockedAckKeys ?? []).toContain(`notify:${at}`)
        store.close()
    })

    it('rewrites a cleared notify projection in one acknowledgement write (#2998)', () => {
        const events: SyncEvent[] = []
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (event: SyncEvent) => { events.push(event) } } as EventPublisher)
        const session = cache.getOrCreateSession(
            'rewind-ack-batch',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const keys = Array.from({ length: 40 }, (_, index) => `notify:${1_700_000_000_000 + index}`)
        store.sessions.setSessionBlockedAck(session.id, {
            at: 1_700_000_000_040,
            reason: 'handled out of band',
            keys
        }, 'default')
        cache.refreshSession(session.id)
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at: 1_700_000_000_039,
            note: 'needs a key'
        })
        events.length = 0
        cache.replaceNotifyAfterTruncate(session.id, null)
        const updates = events.filter((event) => event.type === 'session-updated')
        expect(updates.length).toBe(1)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toEqual([])
        store.close()
    })

    it('rolls a rewind back when the restored footer dismissal cannot commit (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'notify-ack-rewind-transcript-atomic',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_531
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const cache = engine['sessionCache'] as SessionCache
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const realClear = store.sessions.clearSessionBlockedAck.bind(store.sessions)
        const realSet = store.sessions.setSessionBlockedAck.bind(store.sessions)
        store.sessions.clearSessionBlockedAck = () => false
        store.sessions.setSessionBlockedAck = () => false
        expect(() => engine['truncateHubTranscriptFrom'](session.id, 'default', 'footer-b'))
            .toThrow()
        store.sessions.clearSessionBlockedAck = realClear
        store.sessions.setSessionBlockedAck = realSet
        const remaining = store.messages.getAllMessages(session.id)
        expect(remaining.some((message) => message.localId === 'footer-b')).toBe(true)
        const stored = store.sessions.getSessionByNamespace(session.id, 'default')
        expect(stored?.lastNotifyNote).toBe('Waiting on acme/app#99')
        expect(stored?.blockedAckKeys ?? []).toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('does not publish a Claude rewind cut that fails to commit (#2998)', () => {
        const published: SyncEvent[] = []
        const cliUpdates: Array<{ room: string; event: string; update: { body?: { metadata?: { value?: { claudeRewind?: { hubCutApplied?: boolean } } } } } }> = []
        const store = new Store(':memory:')
        const io = {
            of: () => ({
                to: (room: string) => ({
                    emit: (event: string, update: { body?: { metadata?: { value?: { claudeRewind?: { hubCutApplied?: boolean } } } } }) => {
                        cliUpdates.push({ room, event, update })
                    }
                })
            })
        }
        const engine = new SyncEngine(
            store,
            io as never,
            new RpcRegistry(),
            { broadcast(event: SyncEvent) { published.push(event) } } as never
        )
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'notify-ack-rewind-commit-publish',
            { path: '/tmp/project', host: 'localhost', flavor: 'claude' },
            null,
            'default'
        )
        const at = 1_700_000_000_551
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const cache = engine['sessionCache'] as SessionCache
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const storedMeta = store.sessions.getSessionByNamespace(session.id, 'default')
        store.sessions.updateSessionMetadata(
            session.id,
            {
                ...(storedMeta?.metadata ?? {}),
                conversationHistoryPoints: { 'footer-a': true, 'footer-b': true },
                claudeRewind: {
                    targetLocalId: 'footer-b',
                    truncateFromLocalId: 'footer-b',
                    keepBoundary: 'native-boundary-uuid',
                    droppedPrompts: ['native-prompt-uuid']
                }
            },
            storedMeta?.metadataVersion ?? 1,
            'default'
        )
        cache.refreshSession(session.id)
        const revisionBefore = cache.getSession(session.id)?.notifyUpdatedAt ?? 0
        const contentRevisionBefore = cache.getSession(session.id)?.contentRevision ?? 0
        published.length = 0
        cliUpdates.length = 0

        const realTxn = store.runInTransaction.bind(store)
        let depth = 0
        store.runInTransaction = ((fn: () => unknown) => {
            depth += 1
            try {
                return realTxn(() => {
                    const result = fn()
                    if (depth === 1) throw new Error('outer commit failed')
                    return result
                })
            } finally {
                depth -= 1
            }
        }) as typeof store.runInTransaction

        expect(() => engine['truncateHubTranscriptFrom'](session.id, 'default', 'footer-b'))
            .toThrow('outer commit failed')
        store.runInTransaction = realTxn

        const remaining = store.messages.getAllMessages(session.id)
        expect(remaining.some((message) => message.localId === 'footer-b')).toBe(true)
        const stored = store.sessions.getSessionByNamespace(session.id, 'default')
        expect(stored?.lastNotifyNote).toBe('Waiting on acme/app#99')
        expect(stored?.blockedAckKeys ?? []).toContain(`notify:${at}`)
        expect((stored?.metadata as { claudeRewind?: { hubCutApplied?: boolean } } | null)?.claudeRewind?.hubCutApplied)
            .not.toBe(true)
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')
        expect(cache.getSession(session.id)?.notifyUpdatedAt ?? 0).toBe(revisionBefore)
        expect(published.some((event) =>
            event.type === 'session-updated'
            && event.sessionId === session.id
            && (event.data as { lastNotify?: { note?: string | null }; notifyUpdatedAt?: number } | undefined)
                ?.lastNotify?.note === 'Waiting on acme/app#41'
        )).toBe(false)
        expect(cliUpdates.some((entry) =>
            entry.room === `session:${session.id}`
            && entry.update.body?.metadata?.value?.claudeRewind?.hubCutApplied === true
        )).toBe(false)
        expect(published.some((event) =>
            event.type === 'session-updated'
            && event.sessionId === session.id
            && ((event.data as { contentRevision?: number } | undefined)?.contentRevision ?? 0) > contentRevisionBefore
        )).toBe(false)
        expect(published.some((event) => {
            if (event.type !== 'session-updated' || event.sessionId !== session.id) return false
            const points = (event.data as {
                metadata?: { conversationHistoryPoints?: Record<string, true> }
            } | undefined)?.metadata?.conversationHistoryPoints
            return points != null && points['footer-b'] !== true
        })).toBe(false)
        expect((store.sessions.getSessionByNamespace(session.id, 'default')?.metadata as {
            conversationHistoryPoints?: Record<string, true>
        } | null)?.conversationHistoryPoints?.['footer-b']).toBe(true)

        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('publishes a live same-timestamp replacement only after dropping the old dismissal (#2998)', () => {
        const events: SyncEvent[] = []
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (event: SyncEvent) => { events.push(event) } } as EventPublisher)
        const at = 1_700_000_000_541
        const session = cache.getOrCreateSession(
            'notify-ack-live-replace-atomic',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        events.length = 0
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        const updates = events.filter((event) => event.type === 'session-updated')
        expect(updates).toHaveLength(1)
        const published = (updates[0] as {
            data: { lastNotify?: { note: string | null } | null; blockedAck?: { keys?: string[] | null } | null }
        }).data
        expect(published.lastNotify?.note).toBe('Waiting on acme/app#99')
        expect(published.blockedAck?.keys ?? []).not.toContain(`notify:${at}`)
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        store.close()
    })

    it('keeps the prior footer when a live replacement cannot drop its dismissal (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const at = 1_700_000_000_542
        const session = cache.getOrCreateSession(
            'notify-ack-live-replace-rollback',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const footerMessage = (action: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const messageA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41'), 'footer-a', undefined, at, at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#41',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#41' }),
            messageId: messageA.id
        })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const messageB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99'), 'footer-b', undefined, at, at
        )
        const realClear = store.sessions.clearSessionBlockedAck.bind(store.sessions)
        const realSet = store.sessions.setSessionBlockedAck.bind(store.sessions)
        store.sessions.clearSessionBlockedAck = () => false
        store.sessions.setSessionBlockedAck = () => false
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#99',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#99' }),
            messageId: messageB.id
        })
        store.sessions.clearSessionBlockedAck = realClear
        store.sessions.setSessionBlockedAck = realSet
        const stored = store.sessions.getSessionByNamespace(session.id, 'default')
        expect(stored?.lastNotifyNote).toBe('Waiting on acme/app#41')
        expect(stored?.blockedAckKeys ?? []).toContain(`notify:${at}`)
        store.close()
    })

    it('does not rescan the full transcript for done footers after a same-timestamp dismissal (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession(
            'notify-ack-import-over-cap-dismissed-no-full-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_551
        const footerMessage = (status: string, action?: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: `Turn.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status,
                                ...(action ? { action } : {})
                            })}`
                        }]
                    }
                }
            }
        })
        const first = store.messages.addMessage(
            session.id,
            footerMessage('blocked', 'Waiting on acme/app#0'),
            'import-row-first',
            undefined,
            at,
            at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#0',
            receivedAt: first.receivedAt,
            messageId: first.id,
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#0' })
        }, { excludeMessageId: first.id })
        cache.setSessionBlockedAck(
            session.id,
            'handled out of band',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const rows = []
        for (let i = 0; i < 70; i += 1) {
            const blocked = i % 2 === 1
            rows.push(store.messages.addMessage(
                session.id,
                footerMessage(blocked ? 'blocked' : 'done', blocked ? `Waiting on acme/app#${i}` : undefined),
                `import-row-${i}`,
                undefined,
                at,
                at
            ))
        }
        let fullScans = 0
        const realAll = store.messages.getAllMessages.bind(store.messages)
        store.messages.getAllMessages = (sessionId: string) => {
            fullScans += 1
            return realAll(sessionId)
        }
        for (const [i, row] of rows.entries()) {
            const blocked = i % 2 === 1
            cache.setSessionLastNotify(session.id, {
                status: blocked ? 'blocked' : 'done',
                at,
                note: blocked ? `Waiting on acme/app#${i}` : null,
                receivedAt: row.receivedAt,
                messageId: row.id,
                ...(blocked
                    ? { sourceKey: notifyFooterSourceKey({ action: `Waiting on acme/app#${i}` }) }
                    : {})
            }, { excludeMessageId: row.id })
        }
        expect(fullScans).toBe(0)
        store.close()
    })
})

describe('merges share one rule for when a reply reached the agent (#1717)', () => {
    it('answers a destination footer with a LOCAL source reply on a slow runner', async () => {
        // The transcript derivation learned to use hub arrival for a reply
        // with no local id; the merge path kept its own copy of the rule and
        // did not. A slow runner then gave that local reply an `invoked_at`
        // earlier than the footer's hub arrival, so the merge moved the
        // answering reply into the destination transcript and left the row
        // blocked anyway.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_e: SyncEvent) => {} } as EventPublisher)
        const source = cache.getOrCreateSession('local-src', { path: '/tmp', host: 'h' }, null, 'default')
        const target = cache.getOrCreateSession('local-dst', { path: '/tmp', host: 'h' }, null, 'default')
        const hubNow = Date.now()
        const RUNNER_BEHIND = 3_600_000

        cache.setSessionLastNotify(target.id, {
            status: 'blocked', at: hubNow - RUNNER_BEHIND, note: 'needs a key',
            receivedAt: hubNow - 60_000
        })
        // Local reply on the source: no localId, so `invoked_at` is the
        // runner's clock and reads an hour before the footer's hub arrival.
        store.messages.addMessage(source.id, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'cli' }
        }, undefined, null, hubNow - RUNNER_BEHIND + 1_000, hubNow)

        await cache.mergeSessionHistory(source.id, target.id, 'default')

        expect(cache.getSession(target.id)?.lastNotify ?? null).toBeNull()
    })
})

describe('a maintenance turn does not invalidate the footer (#1717)', () => {
    it('keeps the blocker when thinking starts for maintenance, and clears on the next real turn', () => {
        // A scheduled /compact can reach an IDLE OpenCode session, and the
        // launcher sends thinking=true before compaction starts. The
        // maintenance acknowledgement preserved the footer, and then this
        // keepalive deleted it anyway — so when compaction ended without a new
        // status summary the session stayed out of Blocked with nothing having
        // answered it.
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'maintenance-turn')

        cache.markMaintenanceTurn(id)
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })
        expect(cache.getSession(id)?.lastNotify?.status).toBe('blocked')

        // The mark is consumed, so a genuine prompt turn still clears.
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: false })
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })
        expect(cache.getSession(id)?.lastNotify ?? null).toBeNull()
    })

    it('never confirms a maintenance turn, even across a second tick of the same turn (cold-review round 23)', () => {
        // The footer surviving in STORAGE (asserted above) is necessary but
        // not sufficient: `thinkingConfirmed` drives whether the WEB hides
        // the chip while `thinking` is true. Confirming it during compaction
        // hid the same still-unanswered footer, and unhiding it when
        // compaction ended made the arrival tracker read it as a brand-new
        // blocker. `maintenanceTurnSessionIds` is a ONE-SHOT mark consumed on
        // the first tick, so a naive fix that only checks it on the rising
        // edge would correctly protect tick one and then confirm tick two —
        // OpenCode can send `thinking: true` more than once while /compact
        // runs.
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'maintenance-turn-confirmed')

        cache.markMaintenanceTurn(id)
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(false)

        // Second tick, same turn: still thinking, no new mark to consume.
        cache.handleSessionAlive({ sid: id, time: Date.now() + 1, thinking: true })
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(false)

        // Compaction ends; the NEXT genuine turn confirms normally.
        cache.handleSessionAlive({ sid: id, time: Date.now() + 2, thinking: false })
        cache.handleSessionAlive({ sid: id, time: Date.now() + 3, thinking: true })
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(true)
    })

    it('never confirms an IMMEDIATE /compact sent through the ordinary queue path (cold-review round 24)', () => {
        // Sending /compact as an ordinary message (e.g. from HAPI itself,
        // rather than OpenCode scheduling it internally) queues it first —
        // `markMessageQueued` flips `thinking` true and `thinkingConfirmed`
        // false BEFORE the CLI ever acknowledges it is maintenance. By the
        // time `markMaintenanceTurn` arrives, there is no `!wasThinking`
        // rising edge left for the round-23 fix to catch — thinking was
        // already true. The first genuine keepalive that follows would
        // then confirm the turn and hide the footer, exactly the bug round
        // 23 fixed, just reached through a different sequencing.
        const { cache } = makeCache()
        const id = seedBlocked(cache, 'immediate-compact')

        cache.markMessageQueued(id)
        expect(cache.getSession(id)?.thinking).toBe(true)
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(false)

        // The CLI's ack that this queued command is maintenance arrives
        // AFTER thinking already rose.
        cache.markMaintenanceTurn(id)
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(false)

        // The CLI's first genuine keepalive for the compaction itself.
        cache.handleSessionAlive({ sid: id, time: Date.now(), thinking: true })
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(false)
        expect(cache.getSession(id)?.lastNotify?.status).toBe('blocked')

        // Compaction ends; the NEXT genuine turn still confirms normally.
        cache.handleSessionAlive({ sid: id, time: Date.now() + 1, thinking: false })
        cache.handleSessionAlive({ sid: id, time: Date.now() + 2, thinking: true })
        expect(cache.getSession(id)?.thinkingConfirmed).toBe(true)
    })
})

describe('notify revision is whatever SQLite says (#1717)', () => {
    it('never broadcasts a revision the row does not hold', () => {
        // The browser orders notify/ack payloads by `notifyUpdatedAt`, so the
        // hub must have exactly one counter. SQLite versions a clear off the
        // *boundary* timestamp — the answering message's clock, usually well in
        // the past — while this path used to invent `Date.now()`. The patch
        // then outran the row, and the next refresh looked older than a payload
        // the browser had already applied, so it was dropped. In a merge that
        // dropped payload is the one carrying the transferred dismissal, and a
        // row the operator had marked unblocked went back to blocked.
        const store = new Store(':memory:')
        const emitted: SyncEvent[] = []
        const cache = new SessionCache(store, { emit: (event: SyncEvent) => { emitted.push(event) } } as EventPublisher)
        const id = seedBlocked(cache, 'notify-revision')

        emitted.length = 0
        // The two counters only diverge once the clock has moved since the
        // footer was stored: SQLite then advances the row by one from its own
        // value while a now-based bump jumps the whole elapsed interval ahead.
        // Any real gap between an agent reporting blocked and the operator
        // answering is enormously longer than this.
        const until = Date.now() + 3
        while (Date.now() < until) { /* advance the clock deterministically */ }

        // A reply delivered an hour ago: the boundary SQLite versions the
        // clear from is in the past, so the row cannot reach hub-now.
        cache.clearSessionLastNotify(id, Date.now() - 3_600_000)

        const row = store.sessions.getSessionByNamespace(id, 'default')
        const patch = emitted
            .filter((event) => event.type === 'session-updated')
            .map((event) => (event as { data: { notifyUpdatedAt?: number } }).data)
            .at(-1)
        expect(row?.lastNotifyUpdatedAt).toBeGreaterThan(0)
        expect(patch?.notifyUpdatedAt).toBe(row!.lastNotifyUpdatedAt!)
        expect(cache.getSession(id)?.notifyUpdatedAt).toBe(row!.lastNotifyUpdatedAt!)
    })
})

describe('the acknowledgement broadcast stays inside its own schema (#1717)', () => {
    it('publishes the persisted, bounded key set on the (limit+1)th distinct dismissal', () => {
        // The cache keeps dismissal keys after their prompts resolve, so a
        // long-lived session reaches the bound. SQLite trims there; the
        // broadcast did not, so it carried one key over the schema's own
        // limit and the web rejected the whole session — other tabs silently
        // missed the live dismissal.
        const store = new Store(':memory:')
        const emitted: SyncEvent[] = []
        const cache = new SessionCache(store, {
            emit: (event: SyncEvent) => { emitted.push(event) }
        } as EventPublisher)
        const session = cache.getOrCreateSession(
            'ack-bound',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        for (let i = 0; i < ACK_KEYS_RETENTION_LIMIT + 1; i++) {
            cache.setSessionBlockedAck(session.id, 'handled', Date.now() + i, `request:r${i}`)
        }

        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        const last = emitted
            .filter((event) => event.type === 'session-updated')
            .map((event) => (event as { data: { blockedAck?: { keys?: string[] | null } } }).data)
            .at(-1)

        expect(row?.blockedAckKeys).toHaveLength(ACK_KEYS_RETENTION_LIMIT)
        expect(last?.blockedAck?.keys).toHaveLength(ACK_KEYS_RETENTION_LIMIT)
        // And it is the SAME bounded set the row holds, not merely the same size.
        expect(last?.blockedAck?.keys).toEqual(row?.blockedAckKeys ?? [])
        expect(cache.getSession(session.id)?.blockedAck?.keys).toEqual(row?.blockedAckKeys ?? [])
    })

    it('never evicts a dismissal whose request is still pending, even when the limit\'s worth of later ones arrive (cold-review round 21)', () => {
        // The bound used to keep "the newest N" by position alone. An OLD
        // dismissal whose request stayed open through N later, already-
        // resolved dismissals got evicted on position, and the web then
        // presented that still-open, already-dismissed request as blocked
        // again — a store bug, not a stale cache: the key was genuinely gone.
        const store = new Store(':memory:')
        const emitted: SyncEvent[] = []
        const cache = new SessionCache(store, {
            emit: (event: SyncEvent) => { emitted.push(event) }
        } as EventPublisher)
        const session = cache.getOrCreateSession(
            'ack-bound-live',
            { path: '/tmp/project', host: 'localhost' },
            // Five requests that stay open through every later dismissal below.
            { requests: {
                r0: { tool: 'Bash', arguments: {} },
                r1: { tool: 'Bash', arguments: {} },
                r2: { tool: 'Bash', arguments: {} },
                r3: { tool: 'Bash', arguments: {} },
                r4: { tool: 'Bash', arguments: {} }
            }, completedRequests: {} },
            'default'
        )

        // Dismiss the five still-open requests first (oldest), then enough
        // more — whose requests are NOT in agentState, already resolved by
        // the time they were dismissed — to land one over the bound.
        const total = ACK_KEYS_RETENTION_LIMIT + 1
        for (let i = 0; i < 5; i++) {
            cache.setSessionBlockedAck(session.id, 'handled', Date.now() + i, `request:r${i}`)
        }
        for (let i = 5; i < total; i++) {
            cache.setSessionBlockedAck(session.id, 'handled', Date.now() + i, `request:r${i}`)
        }

        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        const keys = row?.blockedAckKeys ?? []

        expect(keys).toHaveLength(ACK_KEYS_RETENTION_LIMIT)
        // Every still-open request survives regardless of how old its
        // dismissal is.
        for (let i = 0; i < 5; i++) {
            expect(keys).toContain(`request:r${i}`)
        }
        // Budget for resolved keys is (limit - 5), so only the OLDEST
        // resolved dismissal (r5) is evicted to make room — not a live one.
        expect(keys).not.toContain('request:r5')
        for (let i = 6; i < total; i++) {
            expect(keys).toContain(`request:r${i}`)
        }

        const last = emitted
            .filter((event) => event.type === 'session-updated')
            .map((event) => (event as { data: { blockedAck?: { keys?: string[] | null } } }).data)
            .at(-1)
        expect(last?.blockedAck?.keys).toEqual(keys)
    })

    it('keeps a full-session snapshot inside its own schema when 65 live dismissals are all still pending (cold-review round 22)', () => {
        // Round 21 never evicted a LIVE key, but also never capped how many
        // live keys could pile up — with 65 requests simultaneously pending
        // and dismissed, the old 64-key schema bound rejected the whole
        // snapshot even though every key was genuinely live and correctly
        // preserved. The fix raises the schema bound to match the system's
        // own ceiling on pending-request identities, not the retention
        // budget for RESOLVED keys.
        const store = new Store(':memory:')
        const emitted: SyncEvent[] = []
        const cache = new SessionCache(store, {
            emit: (event: SyncEvent) => { emitted.push(event) }
        } as EventPublisher)
        const requests: Record<string, { tool: string; arguments: Record<string, never> }> = {}
        for (let i = 0; i < 65; i++) {
            requests[`r${i}`] = { tool: 'Bash', arguments: {} }
        }
        const session = cache.getOrCreateSession(
            'ack-bound-all-live',
            { path: '/tmp/project', host: 'localhost' },
            { requests, completedRequests: {} },
            'default'
        )

        for (let i = 0; i < 65; i++) {
            cache.setSessionBlockedAck(session.id, 'handled', Date.now() + i, `request:r${i}`)
        }

        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        const keys = row?.blockedAckKeys ?? []

        // All 65 survive — none evicted, because all 65 are live — and the
        // count stays comfortably inside SessionBlockedAckSchema's bound.
        expect(keys).toHaveLength(65)
        for (let i = 0; i < 65; i++) {
            expect(keys).toContain(`request:r${i}`)
        }
        expect(() => SessionBlockedAckSchema.parse({ at: Date.now(), reason: 'handled', keys })).not.toThrow()
    })

    it('keeps a full-session snapshot inside its own schema when the footer shares the live dismissal budget (cold-review round 23)', () => {
        // PENDING_REQUEST_REFS_CAP (200) alone forgot that a dismissal can
        // ALSO cover the current footer, which is a separate live key
        // (`notify:<at>`) from any of the up-to-200 request keys. 200 live
        // request dismissals plus one live footer dismissal is 201 keys,
        // every one of them genuinely live — the fix bounds both the
        // retention limit and the schema at that true ceiling instead.
        const store = new Store(':memory:')
        const emitted: SyncEvent[] = []
        const cache = new SessionCache(store, {
            emit: (event: SyncEvent) => { emitted.push(event) }
        } as EventPublisher)
        const requests: Record<string, { tool: string; arguments: Record<string, never> }> = {}
        for (let i = 0; i < 200; i++) {
            requests[`r${i}`] = { tool: 'Bash', arguments: {} }
        }
        const session = cache.getOrCreateSession(
            'ack-bound-footer-plus-requests',
            { path: '/tmp/project', host: 'localhost' },
            { requests, completedRequests: {} },
            'default'
        )
        const footerAt = Date.now()
        cache.setSessionLastNotify(session.id, { status: 'blocked', at: footerAt, note: 'needs creds' })

        cache.setSessionBlockedAck(session.id, 'handled', footerAt, `notify:${footerAt}`, cache.getSession(session.id)?.notifyUpdatedAt)
        for (let i = 0; i < 200; i++) {
            cache.setSessionBlockedAck(session.id, 'handled', Date.now() + i, `request:r${i}`)
        }

        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        const keys = row?.blockedAckKeys ?? []

        // All 201 survive — the footer key is just as live as any request
        // key, so none is evicted — and the count still validates against
        // SessionBlockedAckSchema.
        expect(keys).toHaveLength(201)
        expect(keys).toContain(`notify:${footerAt}`)
        for (let i = 0; i < 200; i++) {
            expect(keys).toContain(`request:r${i}`)
        }
        expect(() => SessionBlockedAckSchema.parse({ at: Date.now(), reason: 'handled', keys })).not.toThrow()
    })

    it('keeps a full-session snapshot inside its own schema at 202 live dismissals, past the OLD 201 cap (cold-review round 24)', () => {
        // `PENDING_REQUEST_REFS_CAP` (200) is a preview cap on what one
        // summary SURFACES, not a ceiling on how many requests
        // `AgentState.requests` can actually hold at once — it has no
        // enforced max. Sizing round 23's fix at `PENDING_REQUEST_REFS_CAP +
        // 1` (for the footer) treated the preview cap as if it WERE that
        // ceiling, so 202 simultaneously pending-and-dismissed requests —
        // one more than the 201 it allowed — broke the exact same way again.
        // There is no footer in this repro at all; 202 request keys alone
        // are enough.
        const store = new Store(':memory:')
        const emitted: SyncEvent[] = []
        const cache = new SessionCache(store, {
            emit: (event: SyncEvent) => { emitted.push(event) }
        } as EventPublisher)
        const requests: Record<string, { tool: string; arguments: Record<string, never> }> = {}
        for (let i = 0; i < 202; i++) {
            requests[`r${i}`] = { tool: 'Bash', arguments: {} }
        }
        const session = cache.getOrCreateSession(
            'ack-bound-202-live',
            { path: '/tmp/project', host: 'localhost' },
            { requests, completedRequests: {} },
            'default'
        )

        for (let i = 0; i < 202; i++) {
            cache.setSessionBlockedAck(session.id, 'handled', Date.now() + i, `request:r${i}`)
        }

        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        const keys = row?.blockedAckKeys ?? []

        expect(keys).toHaveLength(202)
        for (let i = 0; i < 202; i++) {
            expect(keys).toContain(`request:r${i}`)
        }
        expect(() => SessionBlockedAckSchema.parse({ at: Date.now(), reason: 'handled', keys })).not.toThrow()
    })

    it('never exceeds the cap no matter how far past it live dismissals go (cold-review round 25)', () => {
        // Round 22 picked 65, round 23 picked 201, round 24 picked 2000 —
        // each derived (or re-derived) from one specific repro instead of
        // from the actual invariant. `AgentState.requests` has no enforced
        // limit, so any fixed number eventually meets a real case one key
        // over it — picking a bigger number just relocates the N+1 failure.
        // The fix is structural: once every resolved key is already gone,
        // `serialiseAckKeys` now evicts the oldest LIVE ones too instead of
        // growing past the bound. Proven here at a scale (limit + 500) well
        // beyond anything a "round up" patch would plausibly guess next.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const total = ACK_KEYS_RETENTION_LIMIT + 500
        const session = cache.getOrCreateSession(
            'ack-bound-beyond-any-cap',
            { path: '/tmp/project', host: 'localhost' },
            { requests: {}, completedRequests: {} },
            'default'
        )
        // `SessionCache.setSessionBlockedAck` rebuilds its live-key set from
        // every entry in `agentState.requests` on each call (cold-review
        // round 21), so dismissing this many keys one at a time through it
        // would cost O(total^2) — an unrelated, pre-existing expense this
        // test doesn't need to pay to prove `serialiseAckKeys`'s eviction
        // bound. Building the key sets in plain JS and calling the store
        // directly exercises the exact function this fix changed, at the
        // same scale, in O(total).
        const dismissedKeys: string[] = []
        const livePendingKeys = new Set<string>()
        for (let i = 0; i < total; i++) {
            const key = `request:r${i}`
            dismissedKeys.push(key)
            livePendingKeys.add(key)
        }
        store.sessions.setSessionBlockedAck(
            session.id,
            { at: Date.now(), reason: 'handled', keys: dismissedKeys, livePendingKeys },
            'default'
        )

        const row = store.sessions.getSessionByNamespace(session.id, 'default')
        const keys = row?.blockedAckKeys ?? []

        // The structural guarantee: never more than the limit, regardless of
        // how far past it live dismissals go.
        expect(keys.length).toBeLessThanOrEqual(ACK_KEYS_RETENTION_LIMIT)
        expect(() => SessionBlockedAckSchema.parse({ at: Date.now(), reason: 'handled', keys })).not.toThrow()
        // The newest live dismissals survive; the oldest are what gets
        // evicted once there is nothing resolved left to make room with.
        expect(keys).toContain(`request:r${total - 1}`)
        expect(keys).not.toContain('request:r0')
    })

    it('does not evict live request dismissals when a footer adds occurrence metadata (#2998)', () => {
        // 1,999 live request dismissals plus a transcript-backed footer
        // write notify:<at>, nfs, and nfi. Those companion keys must not
        // consume the client-visible 2,000-key budget.
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const requestCount = ACK_KEYS_RETENTION_LIMIT - 1
        const requests: Record<string, { tool: string; arguments: Record<string, never> }> = {}
        for (let i = 0; i < requestCount; i++) {
            requests[`r${i}`] = { tool: 'Bash', arguments: {} }
        }
        const session = cache.getOrCreateSession(
            'ack-bound-footer-companions',
            { path: '/tmp/project', host: 'localhost' },
            { requests, completedRequests: {} },
            'default'
        )
        const requestKeys = Array.from({ length: requestCount }, (_, i) => `request:r${i}`)
        store.sessions.setSessionBlockedAck(
            session.id,
            {
                at: Date.now(),
                reason: 'handled',
                keys: requestKeys,
                livePendingKeys: new Set(requestKeys)
            },
            'default'
        )

        const at = 1_700_000_000_201
        const message = store.messages.addMessage(
            session.id,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            'footer-a',
            undefined,
            at,
            at
        )
        cache.setSessionLastNotify(session.id, {
            status: 'blocked',
            at,
            note: 'Waiting on acme/app#42',
            sourceKey: notifyFooterSourceKey({ action: 'Waiting on acme/app#42' }),
            messageId: message.id
        })
        cache.setSessionBlockedAck(session.id, 'handled out of band', at + 1_000, `notify:${at}`, cache.getSession(session.id)?.notifyUpdatedAt)

        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        for (let i = 0; i < requestCount; i++) {
            expect(keys).toContain(`request:r${i}`)
        }
        expect(keys).toContain(`notify:${at}`)
        const published = cache.getSession(session.id)?.blockedAck?.keys ?? []
        expect(() => SessionBlockedAckSchema.parse({
            at: at + 1_000,
            reason: 'handled out of band',
            keys: published
        })).not.toThrow()
    })

    it('bounds companion metadata independently of the visible dismissal cap (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession(
            'ack-bound-companion-metadata',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const base = 1_700_000_100_000
        for (let i = 0; i <= ACK_KEYS_RETENTION_LIMIT; i += 1) {
            const at = base + i
            const message = store.messages.addMessage(
                session.id,
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                        version: 1,
                                        status: 'blocked',
                                        action: `Waiting on acme/app#${i}`
                                    })}`
                                }]
                            }
                        }
                    }
                },
                `footer-${i}`,
                undefined,
                at,
                at
            )
            cache.setSessionLastNotify(session.id, {
                status: 'blocked',
                at,
                note: `Waiting on acme/app#${i}`,
                sourceKey: notifyFooterSourceKey({ action: `Waiting on acme/app#${i}` }),
                messageId: message.id
            })
            cache.setSessionBlockedAck(session.id, 'handled', at + 1_000, `notify:${at}`, cache.getSession(session.id)?.notifyUpdatedAt)
        }

        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        const companions = keys.filter((key) => key.startsWith('nfs:') || key.startsWith('nfi:'))
        const visible = keys.filter((key) => !key.startsWith('nfs:') && !key.startsWith('nfi:'))
        expect(visible.length).toBeLessThanOrEqual(ACK_KEYS_RETENTION_LIMIT)
        expect(companions.length).toBeLessThanOrEqual(ACK_KEYS_RETENTION_LIMIT)
        const published = cache.getSession(session.id)?.blockedAck?.keys ?? []
        expect(published.every((key) => !key.startsWith('nfs:') && !key.startsWith('nfi:'))).toBe(true)
        expect(() => SessionBlockedAckSchema.parse({
            at: Date.now(),
            reason: 'handled',
            keys: published
        })).not.toThrow()
    }, 20_000)

    it('keeps a retained footer row binding when companion retention hits its cap (#2998)', () => {
        const store = new Store(':memory:')
        const cache = new SessionCache(store, { emit: (_event: SyncEvent) => {} } as EventPublisher)
        const session = cache.getOrCreateSession(
            'ack-bound-retain-row-binding',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const base = 1_700_000_200_000
        let firstMessageId = ''
        const firstAt = base
        for (let i = 0; i < 1001; i += 1) {
            const at = base + i
            const message = store.messages.addMessage(
                session.id,
                {
                    role: 'agent',
                    content: {
                        type: 'output',
                        data: {
                            type: 'assistant',
                            message: {
                                content: [{
                                    type: 'text',
                                    text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                        version: 1,
                                        status: 'blocked',
                                        action: `Waiting on acme/app#${i}`
                                    })}`
                                }]
                            }
                        }
                    }
                },
                `footer-${i}`,
                undefined,
                at,
                at
            )
            if (i === 0) firstMessageId = message.id
            cache.setSessionLastNotify(session.id, {
                status: 'blocked',
                at,
                note: `Waiting on acme/app#${i}`,
                sourceKey: notifyFooterSourceKey({ action: `Waiting on acme/app#${i}` }),
                messageId: message.id
            })
            cache.setSessionBlockedAck(
                session.id,
                'handled',
                at + 1_000,
                `notify:${at}`,
                cache.getSession(session.id)?.notifyUpdatedAt
            )
        }
        const keys = store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? []
        expect(keys).toContain(`notify:${firstAt}`)
        expect(keys).toContain(notifyFooterOccurrenceAckKey(firstAt, firstMessageId))
    }, 20_000)
})

describe('a reason-only acknowledgement cannot silently keep a stale key set (#1717 cold-review round 37)', () => {
    it('rejects a reason-only request once a keyed dismissal already exists', () => {
        const { cache } = makeCache()
        const session = cache.getOrCreateSession(
            'reason-only-after-keyed',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionBlockedAck(session.id, 'first', Date.now(), 'request:r0')

        expect(() => cache.setSessionBlockedAck(session.id, 'second, no key')).toThrow(BlockedAckMissingKeyError)
    })

    it('still accepts a reason-only request when the session has never had a keyed dismissal', () => {
        // The legitimate watermark path: no prior keys to guess at, so this
        // genuinely means "everything up to now".
        const { cache } = makeCache()
        const session = cache.getOrCreateSession(
            'reason-only-first-ever',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )

        const ack = cache.setSessionBlockedAck(session.id, 'handled out of band', Date.now())

        expect(ack?.keys ?? null).toBeNull()
        expect(cache.getSession(session.id)?.blockedAck?.reason).toBe('handled out of band')
    })

    it('leaves a keyed request unaffected by the new rejection', () => {
        const { cache } = makeCache()
        const session = cache.getOrCreateSession(
            'keyed-unaffected',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        cache.setSessionBlockedAck(session.id, 'first', Date.now(), 'request:r0')

        const ack = cache.setSessionBlockedAck(session.id, 'second', Date.now(), 'request:r1')

        expect(ack?.keys).toEqual(['request:r0', 'request:r1'])
    })
})

describe('blocked acknowledgement across a session merge (#1717)', () => {
    function makeSession(cache: SessionCache, tag: string): string {
        return cache.getOrCreateSession(
            tag,
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        ).id
    }

    it('carries the source acknowledgement onto the merged row', async () => {
        // The merge moves the source's pending requests across with their
        // original timestamps. Without the watermark they read as newer than
        // nothing and a prompt the operator already dismissed blocks again.
        const { cache } = makeCache()
        const source = makeSession(cache, 'merge-ack-source')
        const target = makeSession(cache, 'merge-ack-target')
        const ackAt = Date.now()
        cache.setSessionBlockedAck(source, 'handled out of band', ackAt)

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.blockedAck?.at).toBe(ackAt)
        expect(cache.getSession(target)?.blockedAck?.reason).toBe('handled out of band')
    })

    it('carries the blocked footer onto the merged row', async () => {
        // `mergeSessionMessages` moves the blocked turn across but replays no
        // `message-added`, so nothing re-derives the signal on the target: the
        // conversation would keep the unanswered footer in its transcript and
        // still vanish from the Blocked section.
        const { cache } = makeCache()
        const source = makeSession(cache, 'merge-notify-source')
        const target = makeSession(cache, 'merge-notify-target')
        const at = Date.now()
        cache.setSessionLastNotify(source, { status: 'blocked', at, note: 'needs a key' })

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.lastNotify?.status).toBe('blocked')
        expect(cache.getSession(target)?.lastNotify?.note).toBe('needs a key')
    })

    it('keeps a transferred dismissal when the destination had a stale sourceKey', async () => {
        // Bot Minor: dest cached key for footer B; merge copies dismissed A —
        // replay of A must not look like a replacement against B's key.
        const { cache, store } = makeCache()
        const source = makeSession(cache, 'merge-sourcekey-source')
        const target = makeSession(cache, 'merge-sourcekey-target')
        const atA = 1_700_000_000_500
        const atB = atA - 10_000
        const keyA = notifyFooterSourceKey({ action: 'Waiting on acme/app#42' })
        const keyB = notifyFooterSourceKey({ action: 'Waiting on acme/app#99' })
        cache.setSessionLastNotify(target, {
            status: 'blocked',
            at: atB,
            note: 'Waiting on acme/app#99',
            sourceKey: keyB
        })
        cache.setSessionLastNotify(source, {
            status: 'blocked',
            at: atA,
            note: 'Waiting on acme/app#42',
            sourceKey: keyA
        })
        cache.setSessionBlockedAck(
            source,
            'handled out of band',
            atA + 1_000,
            `notify:${atA}`,
            cache.getSession(source)?.notifyUpdatedAt
        )
        store.messages.addMessage(
            source,
            {
                role: 'agent',
                content: {
                    type: 'output',
                    data: {
                        type: 'assistant',
                        message: {
                            content: [{
                                type: 'text',
                                text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                    version: 1,
                                    status: 'blocked',
                                    action: 'Waiting on acme/app#42',
                                    summary: 'Waiting on acme/app#42'
                                })}`
                            }]
                        }
                    }
                }
            },
            undefined,
            undefined,
            atA,
            atA
        )

        await cache.mergeSessionHistory(source, target, 'default')
        expect(cache.getSession(target)?.lastNotify?.at).toBe(atA)
        expect(store.sessions.getSessionByNamespace(target, 'default')?.blockedAckKeys)
            .toContain(`notify:${atA}`)

        // Replay of transferred A must keep the dismissal.
        cache.setSessionLastNotify(target, {
            status: 'blocked',
            at: atA,
            note: 'Waiting on acme/app#42',
            sourceKey: keyA
        })
        expect(store.sessions.getSessionByNamespace(target, 'default')?.blockedAckKeys)
            .toContain(`notify:${atA}`)
    })

    it('evicts lastNotifySourceKeys when a session is deleted (#2967)', async () => {
        const { cache } = makeCache()
        const id = makeSession(cache, 'delete-sourcekey')
        const key = notifyFooterSourceKey({ action: 'Waiting on acme/app#42' })
        cache.setSessionLastNotify(id, {
            status: 'blocked',
            at: 1_700_000_000_000,
            note: 'Waiting on acme/app#42',
            sourceKey: key
        })
        const keys = (cache as unknown as { lastNotifySourceKeys: Map<string, string> })
            .lastNotifySourceKeys
        expect(keys.get(id)).toBe(key)
        cache.handleSessionEnd({ sid: id, time: Date.now() })
        await cache.deleteSession(id)
        expect(keys.has(id)).toBe(false)
    })

    it('does not resurrect a footer the destination already answered', async () => {
        // The destination's notify is null because `markMessageQueued` cleared
        // it when the operator replied — not because it never had one. Copying
        // the source's older footer over that would un-answer a blocker.
        const { cache, store } = makeCache()
        const source = makeSession(cache, 'merge-answered-source')
        const target = makeSession(cache, 'merge-answered-target')
        const now = Date.now()
        cache.setSessionLastNotify(source, { status: 'blocked', at: now - 10_000, note: 'stale' })
        store.messages.addMessage(target, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'reply-1', null, now)
        // Delivered, not merely queued: an uninvoked prompt has not reached
        // the agent and must not count as an answer.
        store.messages.markMessagesInvoked(target, ['reply-1'], now)

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.lastNotify ?? null).toBeNull()
    })

    it('finds the answering reply even when it came from the source side', async () => {
        // The reply that answered the source's footer is on the SOURCE, and
        // `mergeSessionMessages` renumbers every destination row ABOVE every
        // source row. A recency-bounded scan of the merged transcript therefore
        // reads back nothing but destination chatter, however much of it there
        // is, and concludes nothing answered the footer — so it carries a
        // blocker onto the merged row that the combined transcript answers.
        // Seq order is not time order after a merge, so the scan cannot be
        // bounded by seq at all.
        const { cache, store } = makeCache()
        const source = makeSession(cache, 'merge-scan-source')
        const target = makeSession(cache, 'merge-scan-target')
        const now = Date.now()

        cache.setSessionLastNotify(source, { status: 'blocked', at: now - 10_000, note: 'stale' })
        store.messages.addMessage(source, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'source-reply', null, now - 5_000)
        store.messages.markMessagesInvoked(source, ['source-reply'], now - 5_000)

        // Enough destination traffic to fill any fixed window on its own.
        for (let i = 0; i < 8; i++) {
            store.messages.addMessage(target, {
                role: 'agent',
                content: { type: 'text', text: `working ${i}` }
            }, `target-${i}`, null, now - 4_000 + i)
        }

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.lastNotify ?? null).toBeNull()
    })

    it('does not let an EARLIER destination reply answer a newer source footer', async () => {
        // `mergeSessionMessages` renumbers every destination row above every
        // source row, so position after a merge is synthetic: an earlier
        // destination prompt ends up "above" a later source footer and read as
        // proof it had answered it, dropping a blocker the merged transcript
        // still plainly contains. Hub arrival times are real and comparable
        // across both sides, so they say what actually happened.
        const { cache, store } = makeCache()
        const source = makeSession(cache, 'merge-order-source')
        const target = makeSession(cache, 'merge-order-target')
        const now = Date.now()

        // Destination prompt delivered FIRST, an hour ago.
        store.messages.addMessage(target, {
            role: 'user',
            content: { type: 'text', text: 'earlier, unrelated' },
            meta: { sentFrom: 'webapp' }
        }, 'early-reply', null, now - 3_600_000, now - 3_600_000)
        store.messages.markMessagesInvoked(target, ['early-reply'], now - 3_600_000)

        // Source blocked AFTER that, and nobody has answered it.
        cache.setSessionLastNotify(source, {
            status: 'blocked', at: now - 60_000, note: 'needs a key', receivedAt: now - 60_000
        })

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.lastNotify?.status).toBe('blocked')
        expect(cache.getSession(target)?.lastNotify?.note).toBe('needs a key')
    })

    it('still lets a LATER destination reply answer the source footer', async () => {
        // The other direction, so the test above cannot pass on a merge that
        // simply never clears anything.
        const { cache, store } = makeCache()
        const source = makeSession(cache, 'merge-order-source-2')
        const target = makeSession(cache, 'merge-order-target-2')
        const now = Date.now()

        cache.setSessionLastNotify(source, {
            status: 'blocked', at: now - 60_000, note: 'needs a key', receivedAt: now - 60_000
        })
        // Delivered after the footer arrived: a genuine answer.
        store.messages.addMessage(target, {
            role: 'user',
            content: { type: 'text', text: 'here you go' },
            meta: { sentFrom: 'webapp' }
        }, 'late-reply', null, now - 30_000, now - 30_000)
        store.messages.markMessagesInvoked(target, ['late-reply'], now - 30_000)

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.lastNotify ?? null).toBeNull()
    })

    it('keeps the newer footer when both rows have one', async () => {
        const { cache } = makeCache()
        const source = makeSession(cache, 'merge-notify-old')
        const target = makeSession(cache, 'merge-notify-new')
        const now = Date.now()
        cache.setSessionLastNotify(source, { status: 'blocked', at: now - 10_000, note: 'older' })
        cache.setSessionLastNotify(target, { status: 'blocked', at: now, note: 'newer' })

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.lastNotify?.note).toBe('newer')
    })

    it('keeps the newer acknowledgement when both rows have one', async () => {
        const { cache } = makeCache()
        const source = makeSession(cache, 'merge-ack-older-source')
        const target = makeSession(cache, 'merge-ack-newer-target')
        const now = Date.now()
        cache.setSessionBlockedAck(source, 'older', now - 10_000)
        cache.setSessionBlockedAck(target, 'newer', now)

        await cache.mergeSessionHistory(source, target, 'default')

        expect(cache.getSession(target)?.blockedAck?.reason).toBe('newer')
    })
})

describe('future-scheduled messages leave the blocker alone (#1717)', () => {
    it('keeps the footer when a reply is scheduled for later, and clears it on an immediate send', async () => {
        // `MessageService.sendMessage` withholds a future-scheduled message
        // from the CLI, so the agent has not been given the reply. Clearing
        // the footer here would erase a blocker nobody answered — and
        // cancelling the schedule would leave it erased.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'scheduled-blocked',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const cache = (engine as unknown as { sessionCache: SessionCache }).sessionCache
        cache.markSessionActive(session.id)

        const seed = () => cache.setSessionLastNotify(
            session.id,
            { status: 'blocked', at: Date.now(), note: 'needs a decision' }
        )

        seed()
        await engine.sendMessage(session.id, { text: 'later', scheduledAt: Date.now() + 3_600_000 })
        expect(cache.getSession(session.id)?.lastNotify?.status).toBe('blocked')

        // Control: an immediate send reaches the agent, and the CLI's
        // confirmed consumption is what clears the footer.
        seed()
        await engine.sendMessage(session.id, { text: 'now' })
        engine.clearSessionLastNotifyOnDelivery(session.id)
        expect(cache.getSession(session.id)?.lastNotify).toBeNull()
    })
})

describe('startup notify backfill (#1717)', () => {
    it('does not treat a future-scheduled reply as an answer', async () => {
        // `MessageService.sendMessage` withholds a future-scheduled message
        // from the agent, so it has answered nothing. Stopping the scan on it
        // buries an unanswered footer on restart — the same blind spot the
        // live path had at `markMessageQueued`.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-scheduled',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, now - 1_000)
        // Queued for an hour from now: the agent has not seen it.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here is the key' },
            meta: { sentFrom: 'webapp' }
        }, 'later-1', now + 3_600_000, now)

        const stamped = await engine.backfillRecentNotifySignals({ now })

        expect(stamped).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('keeps a blocker whose runner clock predates the prompt that started the turn', async () => {
        // The reviewer's scenario: the runner is 30 seconds behind the hub, and
        // the turn the operator's prompt started ends blocked 10 seconds in.
        // The footer's runner timestamp is therefore 20 seconds BEFORE the
        // hub's invocation stamp for the prompt that caused it, so comparing
        // the two clocks concludes the prompt answered a footer it actually
        // provoked — and the blocker vanishes while sitting in the transcript.
        //
        // Ordered by position instead: the prompt was delivered at a seq below
        // the footer that followed it, so it cannot be its answer.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-skew',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const RUNNER_BEHIND = 30_000

        // The operator's prompt, delivered now by the hub's clock.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'go on then' },
            meta: { sentFrom: 'webapp' }
        }, 'prompt-1', null, now - 1_000)
        store.messages.markMessagesInvoked(session.id, ['prompt-1'], now)

        // The turn it started ends blocked 10s later — but stamped by a runner
        // running 30s slow, so it reads as 20s BEFORE the prompt's delivery.
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        // Runner-stamped author time, hub-stamped arrival: it reached the hub
        // ten seconds after the prompt was delivered, which is the truth the
        // runner's slow clock hides.
        }, undefined, null, now + 10_000 - RUNNER_BEHIND, now + 10_000)

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('pages past the fixed 6-row window to find a footer buried behind trailing sidechain noise (#1717 cold-review round 30)', async () => {
        // The fixed-depth scan only ever read the newest 6 rows — a footer
        // sitting behind 6+ rows that report neither a status nor a reply
        // (sidechain narration, plain tool chatter) sat entirely outside
        // that window. The session never backfilled at all, and restarting
        // the hub kept re-missing it every time.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-buried-footer',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, now - 10_000, now - 10_000)
        // 8 trailing rows that report neither a status nor a reply —
        // more than the fixed 6-row window, nothing decisive in any of them.
        for (let i = 0; i < 8; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `sidechain note ${i}` }] } }
                }
            }, undefined, null, now - 9_000 + i * 1_000, now - 9_000 + i * 1_000)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('does not trust a footer found at an intermediate page until a reply is also in view to rule out a stale replay (#1717 cold-review round 31)', async () => {
        // The round 30 fix paged outward until EITHER a footer or a reply
        // was found — stopping on the footer alone. A footer found at some
        // intermediate depth, with no reply yet in that SAME window, is
        // not yet reliable: a genuine Claude replay of an already-answered
        // footer (same text, same author time — recognized only by
        // CONTENT+time identity, since a live row carries no localId)
        // looks identical to a fresh occurrence until the derivation can
        // also see the original footer+reply pair that would mark it
        // superseded. A window too small to include BOTH the replay and
        // the original pair reads the replay as live.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-stale-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerAuthorAt = now - 40_000
        const footerText = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })

        // Original footer, genuinely answered.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, footerAuthorAt, footerAuthorAt)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'here is the key' }, meta: { sentFrom: 'webapp' }
        }, undefined, null, footerAuthorAt + 1_000, footerAuthorAt + 1_000)

        // 23 padding rows: enough that a 24-row scan from the end does not
        // reach back to the original footer+reply pair above.
        for (let i = 0; i < 23; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `note ${i}` }] } }
                }
            }, undefined, null, footerAuthorAt + 2_000 + i * 100, footerAuthorAt + 2_000 + i * 100)
        }

        // The replay: IDENTICAL text and author time to the original —
        // same content+time identity — landing well within a 24-row scan
        // from the end, but with nothing else decisive in that window.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, footerAuthorAt, now - 10_000)

        // 7 more padding rows after the replay.
        for (let i = 0; i < 7; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `trailing ${i}` }] } }
                }
            }, undefined, null, now - 9_000 + i * 1_000, now - 9_000 + i * 1_000)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(0)
        expect(engine.getSession(session.id)?.lastNotify).toBeNull()
    })

    it('does not trust a found footer just because SOME unrelated reply put a boundary in view, if the window still misses the replay\'s own original pair (#1717 cold-review round 32)', async () => {
        // The round 31 fix stopped paging as soon as ANY boundary was
        // established, assuming that meant the window had enough context.
        // It didn't: an UNRELATED reply can land inside an intermediate
        // window (setting `boundaryAt` non-null) while the ORIGINAL
        // footer+reply pair that would mark a LATER exact-text replay as
        // superseded is still further back, outside that same window.
        // Nothing in view supersedes the replay, so it reads as live.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-unrelated-reply-masks-replay',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerAuthorAt = now - 50_000
        const footerText = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })

        // Original footer, genuinely answered.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, footerAuthorAt, footerAuthorAt)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'here is the key' }, meta: { sentFrom: 'webapp' }
        }, undefined, null, footerAuthorAt + 1_000, footerAuthorAt + 1_000)

        // 23 padding rows: enough that a 24-row scan from the end does not
        // reach back to the original footer+reply pair above.
        for (let i = 0; i < 23; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `note ${i}` }] } }
                }
            }, undefined, null, footerAuthorAt + 2_000 + i * 100, footerAuthorAt + 2_000 + i * 100)
        }

        // An UNRELATED reply, well within a 24-row scan from the end —
        // just some other prompt that has nothing to do with the footer.
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'how is it going' }, meta: { sentFrom: 'webapp' }
        }, undefined, null, now - 11_000, now - 11_000)

        // The replay: IDENTICAL text and author time to the original,
        // landing AFTER the unrelated reply above.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, footerAuthorAt, now - 10_000)

        // 7 more padding rows after the replay.
        for (let i = 0; i < 7; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `trailing ${i}` }] } }
                }
            }, undefined, null, now - 9_000 + i * 1_000, now - 9_000 + i * 1_000)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(0)
        expect(engine.getSession(session.id)?.lastNotify).toBeNull()
    })

    it('recovers a footer sitting beyond the 200-row scan cap (#1717 cold-review round 33)', async () => {
        // `store.messages.getMessages` never returns more than its own
        // 200-row limit no matter how wide a `scanDepth` is requested, so a
        // footer followed by more than 200 tool/sidechain rows was
        // structurally unreachable by widening the scan window — every
        // restart rescanned the same capped suffix and never found it.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-beyond-200-row-cap',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerAt = now - 300_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, footerAt, footerAt)
        for (let i = 0; i < 210; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'tool_use', data: { tool: 'bash', input: {} } } }
            }, undefined, null, footerAt + 1_000 + i * 1_000, footerAt + 1_000 + i * 1_000)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('does not revive a replay inside the 200-row cap when its original+reply pair sits beyond it (#1717 cold-review round 33)', async () => {
        // Same 200-row ceiling as above, other failure direction: a stale
        // exact-text replay lands inside the capped window while the
        // original footer and the reply that answered it sit beyond row
        // 200 — nothing in the capped window supersedes the replay, so it
        // read as a brand new live blocker.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-replay-inside-cap-original-beyond',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerText = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        const originalAt = now - 300_000

        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, originalAt, originalAt)
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'here is the key' }, meta: { sentFrom: 'webapp' }
        }, 'reply-1', null, originalAt + 500, originalAt + 500)
        store.messages.markMessagesInvoked(session.id, ['reply-1'], originalAt + 1_000)

        for (let i = 0; i < 210; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'tool_use', data: { tool: 'bash', input: {} } } }
            }, undefined, null, originalAt + 2_000 + i * 1_000, originalAt + 2_000 + i * 1_000)
        }

        // Same author time as the original (that identity is what makes it
        // a replay, not a new occurrence), arriving much later.
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footerText }] } }
            }
        }, undefined, null, originalAt, now - 1_000)

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(0)
        expect(engine.getSession(session.id)?.lastNotify).toBeNull()
    })

    it('recovers a newer source footer the merge shifted to a lower seq than an older destination reply (#1717 cold-review round 34)', async () => {
        // `mergeSessionMessages` shifts the destination's existing rows
        // ABOVE every incoming source row, so seq no longer tracks real
        // arrival order across the merge seam. The idle short-circuit
        // above assumed it did: an OLDER destination reply landing inside
        // the first small window read as "conclusively idle," even though
        // a NEWER, still-unanswered source footer sat just outside it at a
        // lower seq. `getMessageEpoch` (bumped by the merge) is what tells
        // this scan the shortcut is not safe to trust here.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)

        const target = engine.getOrCreateSession('merge-seam-target', { path: '/tmp', host: 'localhost' }, null, 'default')
        const source = engine.getOrCreateSession('merge-seam-source', { path: '/tmp', host: 'localhost' }, null, 'default')
        const now = Date.now()

        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(source.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } } }
        }, undefined, null, now - 5_000, now - 5_000)

        store.messages.addMessage(target.id, {
            role: 'user', content: { type: 'text', text: 'something unrelated' }, meta: { sentFrom: 'webapp' }
        }, 'target-reply', null, now - 50_000, now - 50_000)
        store.messages.markMessagesInvoked(target.id, ['target-reply'], now - 50_000)
        for (let i = 0; i < 5; i++) {
            store.messages.addMessage(target.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'tool_use', data: { tool: 'bash', input: {} } } }
            }, undefined, null, now - 49_000 + i * 100, now - 49_000 + i * 100)
        }

        store.messages.mergeSessionMessages(source.id, target.id)

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(target.id)?.lastNotify?.status).toBe('blocked')
    })

    it('counts a confirmed queue delivery that collided and lost its localId as answering a footer it followed (#1717 cold-review round 36)', async () => {
        // The merge's collision handling clears `local_id` on the SOURCE
        // copy to sever its ack path, but preserves its genuinely
        // hub-stamped `invoked_at` and `agent_delivered`. Without those
        // surviving the clear, the reply ordering helper read the now-
        // localId-less row as "never queued" and fell back to its much
        // earlier hub-arrival time, leaving a footer it actually answered
        // stuck as blocked.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)

        const target = engine.getOrCreateSession('collision-confirmed-target', { path: '/tmp', host: 'localhost' }, null, 'default')
        const source = engine.getOrCreateSession('collision-confirmed-source', { path: '/tmp', host: 'localhost' }, null, 'default')
        const now = Date.now()
        const footerAt = now - 10_000

        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(target.id, {
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } } }
        }, undefined, null, footerAt, footerAt)
        // Destination's own copy of the colliding local id: still queued,
        // never delivered on its own.
        store.messages.addMessage(target.id, {
            role: 'user', content: { type: 'text', text: 'here is the key' }, meta: { sentFrom: 'webapp' }
        }, 'shared-reply', null, footerAt - 20_000, footerAt - 20_000)

        // Source's copy: queued BEFORE the footer, but genuinely delivered
        // AFTER it — a real, hub-confirmed delivery.
        store.messages.addMessage(source.id, {
            role: 'user', content: { type: 'text', text: 'here is the key' }, meta: { sentFrom: 'webapp' }
        }, 'shared-reply', null, footerAt - 15_000, footerAt - 15_000)
        store.messages.markMessagesInvoked(source.id, ['shared-reply'], footerAt + 5_000)

        store.messages.mergeSessionMessages(source.id, target.id)

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(0)
        expect(engine.getSession(target.id)?.lastNotify ?? null).toBeNull()
    })

    it('yields to the event loop between sessions instead of scanning the whole candidate set in one tick (#1717 cold-review round 34)', async () => {
        // A session whose scan falls through to the unbounded transcript
        // read (rounds 33/34) can take real time on its own; a fleet of
        // them hitting that path on the same restart must not run
        // back-to-back inside one synchronous timer callback, or REST and
        // Socket.IO traffic stalls for however long the whole candidate
        // set takes. Proven by racing a `setImmediate` scheduled AFTER the
        // backfill starts but BEFORE it is awaited: if the loop never
        // yields, that macrotask cannot run until the backfill's own
        // promise has already resolved.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const now = Date.now()
        for (let i = 0; i < 5; i++) {
            engine.getOrCreateSession(`yield-check-${i}`, { path: '/tmp', host: 'localhost' }, null, 'default')
        }

        let otherMacrotaskRanDuringBackfill = false
        const backfillPromise = engine.backfillRecentNotifySignals({ now })
        setImmediate(() => { otherMacrotaskRanDuringBackfill = true })
        await backfillPromise

        expect(otherMacrotaskRanDuringBackfill).toBe(true)
    })

    it('discards a chunked fallback scan that spans a concurrent rewind rather than resurrecting a deleted footer (#1717 cold-review round 36)', async () => {
        // Each yield between pages is a window for a rewind to delete a
        // row a page already read. The rewind's OWN reconciliation
        // correctly derives and writes state from the retained (now
        // shorter) history — but the in-flight scan's accumulated pages
        // still contain the deleted footer. Finishing anyway and
        // stamping its signal would overwrite that correct, more recent
        // write with one computed from data that no longer exists.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-rewind-mid-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerAt = now - 1_300_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, 'rewind-mid-scan-footer', null, footerAt, footerAt)
        // 1200 rows after the footer: beyond the 200-row scan cap AND wide
        // enough to force the chunked fallback across three 500-row pages,
        // giving the rewind a real window between the first and second.
        for (let i = 0; i < 1200; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'tool_use', data: { tool: 'bash', input: {} } } }
            }, undefined, null, footerAt + 1_000 + i * 1_000, footerAt + 1_000 + i * 1_000)
        }

        let pageCalls = 0
        const originalGetMessagesPage = store.messages.getMessagesPage.bind(store.messages)
        store.messages.getMessagesPage = (sessionId, afterSeq, limit) => {
            pageCalls += 1
            // After the FIRST page is read (and before the scan reaches the
            // footer, which sits before all 1200 tool rows), simulate a
            // rewind: delete the footer and everything after it, then run
            // the SAME write path real rewind reconciliation uses.
            if (pageCalls === 2) {
                store.messages.truncateMessagesFromLocalId(sessionId, 'rewind-mid-scan-footer')
                engine.reconcileNotifySignalAfterImport(sessionId)
            }
            return originalGetMessagesPage(sessionId, afterSeq, limit)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(0)
        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
        expect(pageCalls).toBeGreaterThan(1)
    })

    it('retries a chunked fallback scan invalidated by an epoch bump unrelated to notify state (#1717 cold-review round 36)', async () => {
        // Not every epoch bump is a rewind or a merge. Cancelling a
        // queued prompt bumps it too, and does no notify reconciliation
        // of its own — discarding unconditionally there would leave a
        // session that still ends in a genuinely unanswered footer
        // sitting out of Blocked until the next restart's scan. A
        // bounded retry absorbs this: the second attempt's own epoch
        // check passes because nothing further changed during it.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-cancellation-mid-scan',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerAt = now - 1_300_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, footerAt, footerAt)
        // A future-scheduled prompt, cancelled mid-scan — unrelated to
        // the footer or the blocked status, but still bumps the epoch.
        store.messages.addMessage(session.id, {
            role: 'user', content: { type: 'text', text: 'scheduled later' }, meta: { sentFrom: 'webapp' }
        }, 'cancellation-mid-scan-scheduled', footerAt + 500, footerAt, footerAt)
        // 1200 rows after the footer: beyond the 200-row scan cap AND wide
        // enough to force the chunked fallback across three 500-row pages.
        for (let i = 0; i < 1200; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'tool_use', data: { tool: 'bash', input: {} } } }
            }, undefined, null, footerAt + 1_000 + i * 1_000, footerAt + 1_000 + i * 1_000)
        }

        let pageCalls = 0
        const originalGetMessagesPage = store.messages.getMessagesPage.bind(store.messages)
        store.messages.getMessagesPage = (sessionId, afterSeq, limit) => {
            pageCalls += 1
            if (pageCalls === 2) {
                store.messages.cancelQueuedMessage(sessionId, 'cancellation-mid-scan-scheduled')
            }
            return originalGetMessagesPage(sessionId, afterSeq, limit)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        expect(pageCalls).toBeGreaterThan(1)
    })

    it('reads the unbounded fallback scan in bounded pages rather than one synchronous decode of the whole transcript (#1717 cold-review round 36)', async () => {
        // The round-33 fallback (footer beyond the 200-row scan cap) used
        // to call `getAllMessages` once and decode the entire transcript
        // synchronously. A long-running session with a deep transcript
        // would block the event loop for however long that one decode
        // took. Proven two ways: `getMessagesPage` is called more than
        // once for a transcript wider than a single page, and the
        // correct footer still surfaces from beyond the second page —
        // nothing is lost or duplicated at the page seam.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-chunked-fallback',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footerAt = now - 700_000
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, footerAt, footerAt)
        // 600 rows after the footer: beyond the 200-row scan cap AND wide
        // enough to force the chunked fallback across more than one page.
        for (let i = 0; i < 600; i += 1) {
            store.messages.addMessage(session.id, {
                role: 'agent',
                content: { type: 'output', data: { type: 'tool_use', data: { tool: 'bash', input: {} } } }
            }, undefined, null, footerAt + 1_000 + i * 1_000, footerAt + 1_000 + i * 1_000)
        }

        let pageCalls = 0
        const originalGetMessagesPage = store.messages.getMessagesPage.bind(store.messages)
        store.messages.getMessagesPage = (sessionId, afterSeq, limit) => {
            pageCalls += 1
            return originalGetMessagesPage(sessionId, afterSeq, limit)
        }

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        expect(pageCalls).toBeGreaterThan(1)
    })

    it('does not let a locally handled command answer a footer during reconciliation', async () => {
        // The live path already skips the clear for a command the CLI handled
        // itself, but the store still stamps the row's `invoked_at`, so every
        // path that re-derives "was this answered?" from the transcript later
        // — backfill, rewind, merge — read it as a delivered reply. The
        // disposition is persisted now, so they agree with the live decision.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-local-command',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, now - 10_000, now - 10_000)
        // `/model` — consumed and stamped, but handled inside the CLI.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: '/model' },
            meta: { sentFrom: 'webapp' }
        }, 'slash-1', null, now - 5_000)
        store.messages.markMessagesInvoked(session.id, ['slash-1'], now - 5_000, { agentDelivered: false })

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('still lets a genuinely delivered reply answer a footer', async () => {
        // Positive control for both tests above: the scan must still stop at a
        // real reply, or they would pass on a predicate that never matches.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-answered',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, now - 10_000, now - 10_000)
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here is the key' },
            meta: { sentFrom: 'webapp' }
        }, 'reply-1', null, now - 5_000, now - 5_000)
        store.messages.markMessagesInvoked(session.id, ['reply-1'], now - 5_000)

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(0)
        expect(engine.getSession(session.id)?.lastNotify ?? null).toBeNull()
    })

    it('does not treat an overdue but never-invoked reply as an answer', async () => {
        // Due time is not delivery. A scheduled reply can pass its due time
        // while the agent is offline and still have a null invokedAt — the
        // agent never saw it, so the blocker it was meant to answer stands.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'backfill-overdue',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const now = Date.now()
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(session.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, now - 10_000)
        // Due an hour ago, never invoked: the agent was offline throughout.
        store.messages.addMessage(session.id, {
            role: 'user',
            content: { type: 'text', text: 'here is the key' },
            meta: { sentFrom: 'webapp' }
        }, 'overdue-1', now - 3_600_000, now - 5_000)

        expect(await engine.backfillRecentNotifySignals({ now })).toBe(1)
        expect(engine.getSession(session.id)?.lastNotify?.status).toBe('blocked')
    })

    it('reaches a recently-active session ranked past the per-batch cap (cold-review round 27)', async () => {
        // Candidates are sorted newest-first and the batch cap is 2 here.
        // Two NEWER sessions have nothing to stamp; a third, OLDER session
        // (still inside the 24h window) carries a genuine unanswered
        // footer. A single `.slice(0, maxSessions)` cutoff excludes that
        // third session from the scan entirely — permanently, since this
        // backfill runs once per restart and the same two newer sessions
        // would occupy the cap again next time.
        const { SyncEngine } = await import('./syncEngine')
        const { RpcRegistry } = await import('../socket/rpcRegistry')
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const now = Date.now()

        // `addMessage` stamps `updatedAt` from the real insert clock, not
        // the message's own (backdated) `createdAt` — pin it explicitly so
        // the candidate sort order ("newest-first") does not depend on
        // which of these three `getOrCreateSession`/`addMessage` calls the
        // test happens to run first in real wall-clock time.
        const sessionTags: Array<[string, number]> = [['newer-a', now + 20_000], ['newer-b', now + 10_000]]
        for (const [tag, pinnedUpdatedAt] of sessionTags) {
            const session = engine.getOrCreateSession(
                `backfill-batch-${tag}`, { path: '/tmp/project', host: 'localhost' }, null, 'default'
            )
            store.messages.addMessage(session.id, {
                role: 'user', content: { type: 'text', text: 'hello' }, meta: { sentFrom: 'webapp' }
            }, `${tag}-msg`, null, now - 1_000)
            engine.recordSessionActivity(session.id, pinnedUpdatedAt)
        }

        const olderBlocked = engine.getOrCreateSession(
            'backfill-batch-older', { path: '/tmp/project', host: 'localhost' }, null, 'default'
        )
        const footer = 'Prose.\n\nAGENT_NOTIFY_SUMMARY '
            + JSON.stringify({ version: 1, status: 'blocked', summary: 'needs a key' })
        store.messages.addMessage(olderBlocked.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: { type: 'assistant', message: { content: [{ type: 'text', text: footer }] } }
            }
        }, undefined, null, now - 60_000, now - 60_000)
        engine.recordSessionActivity(olderBlocked.id, now + 1_000)

        const stamped = await engine.backfillRecentNotifySignals({ now, maxSessions: 2 })

        expect(stamped).toBe(1)
        expect(engine.getSession(olderBlocked.id)?.lastNotify?.status).toBe('blocked')
    })

    it('keeps an open replacement-footer dialog valid when Claude replays that footer after a historical same-at dismissal (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const session = engine.getOrCreateSession(
            'claude-historical-replay-dialog',
            { path: '/tmp/project', host: 'localhost' },
            null,
            'default'
        )
        const at = 1_700_000_000_611
        const footerMessage = (action: string, uuid: string) => ({
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    uuid,
                    message: {
                        content: [{
                            type: 'text',
                            text: `Stuck.\nAGENT_NOTIFY_SUMMARY ${JSON.stringify({
                                version: 1,
                                status: 'blocked',
                                action
                            })}`
                        }]
                    }
                }
            }
        })
        const ingest = (message: { id: string; seq: number; localId: string | null; content: unknown; createdAt: number; receivedAt?: number | null; invokedAt?: number | null }) => {
            engine.handleRealtimeEvent({
                type: 'message-received',
                sessionId: session.id,
                message: {
                    id: message.id,
                    seq: message.seq,
                    localId: message.localId,
                    content: message.content,
                    createdAt: message.createdAt,
                    receivedAt: message.receivedAt,
                    invokedAt: message.invokedAt
                }
            })
        }
        const cache = engine['sessionCache'] as SessionCache
        const firstA = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#41', 'claude-footer-a'), undefined, null, at, at
        )
        ingest(firstA)
        cache.setSessionBlockedAck(
            session.id,
            'handled A',
            at + 1_000,
            `notify:${at}`,
            cache.getSession(session.id)?.notifyUpdatedAt
        )
        const firstB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99', 'claude-footer-b'), undefined, null, at, at + 5
        )
        ingest(firstB)
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .not.toContain(`notify:${at}`)
        const openedRevision = cache.getSession(session.id)?.notifyUpdatedAt
        const replayB = store.messages.addMessage(
            session.id, footerMessage('Waiting on acme/app#99', 'claude-footer-b'), undefined, null, at, at + 10
        )
        expect(replayB.id).not.toBe(firstB.id)
        ingest(replayB)
        expect(cache.getSession(session.id)?.lastNotify?.note).toBe('Waiting on acme/app#99')
        expect(cache.getSession(session.id)?.notifyUpdatedAt).toBe(openedRevision)
        cache.setSessionBlockedAck(
            session.id,
            'handled B',
            at + 2_000,
            `notify:${at}`,
            openedRevision
        )
        expect(store.sessions.getSessionByNamespace(session.id, 'default')?.blockedAckKeys ?? [])
            .toContain(`notify:${at}`)
        engine.stop()
        store.close()
    })

    it('reloads cached dismissal state after a failed Codex merge commit (#2998)', async () => {
        const store = new Store(':memory:')
        const io = { of: () => ({ to: () => ({ emit() {} }) }) }
        const engine = new SyncEngine(store, io as never, new RpcRegistry(), { broadcast() {} } as never)
        liveEngines.push(engine)
        const canonical = store.sessions.getOrCreateSession(
            'canon-merge-commit-fail',
            { codexSessionId: 'codex-thread-merge-commit-fail', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const duplicate = store.sessions.getOrCreateSession(
            'dup-merge-commit-fail',
            { codexSessionId: 'codex-thread-merge-commit-fail', path: '/tmp', host: 'h' },
            {},
            'default'
        )
        const base = 1_700_000_000_621
        for (let i = 0; i < 8; i += 1) {
            store.messages.addImportedMessage(canonical.id, {
                role: 'agent',
                content: {
                    type: 'output',
                    data: { type: 'assistant', message: { content: [{ type: 'text', text: `pad ${i}` }] } }
                }
            }, `merge-fail-pad-${i}`, base - 10_000)
        }
        store.messages.addImportedMessage(canonical.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: 'Stuck.\nAGENT_NOTIFY_SUMMARY '
                                + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#41' })
                        }]
                    }
                }
            }
        }, 'merge-fail-canon-footer', base)
        store.messages.addImportedMessage(duplicate.id, {
            role: 'agent',
            content: {
                type: 'output',
                data: {
                    type: 'assistant',
                    message: {
                        content: [{
                            type: 'text',
                            text: 'Stuck.\nAGENT_NOTIFY_SUMMARY '
                                + JSON.stringify({ version: 1, status: 'blocked', action: 'Waiting on acme/app#99' })
                        }]
                    }
                }
            }
        }, 'merge-fail-dup-footer', base)
        const cache = engine['sessionCache'] as SessionCache
        cache.getOrCreateSession(
            'canon-merge-commit-fail',
            { path: '/tmp', host: 'h' },
            null,
            'default'
        )
        cache.setSessionLastNotify(canonical.id, {
            status: 'blocked',
            at: base,
            note: 'Waiting on acme/app#41'
        })
        cache.setSessionBlockedAck(
            canonical.id,
            'handled',
            base + 1_000,
            `notify:${base}`,
            cache.getSession(canonical.id)?.notifyUpdatedAt
        )
        const keysBefore = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
        const revisionBefore = cache.getSession(canonical.id)?.notifyUpdatedAt ?? 0
        expect(keysBefore).toContain(`notify:${base}`)

        const app = new Hono<WebAppEnv>()
        app.use('*', async (c, next) => {
            c.set('namespace', 'default')
            await next()
        })
        app.route('/api', createCodexDesktopRoutes({ store, getSyncEngine: () => engine }))

        const realTxn = store.runInTransaction.bind(store)
        store.runInTransaction = ((fn: () => unknown) => {
            return realTxn(() => {
                const before = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
                const result = fn()
                const after = store.sessions.getSessionByNamespace(canonical.id, 'default')?.blockedAckKeys ?? []
                if (before.includes(`notify:${base}`) && !after.includes(`notify:${base}`)) {
                    throw new Error('merge commit failed')
                }
                return result
            })
        }) as typeof store.runInTransaction

        const response = await app.request('/api/codex/merge-duplicate-sessions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionIds: ['codex-thread-merge-commit-fail'] })
        })
        store.runInTransaction = realTxn
        expect(await response.json()).toMatchObject({ success: false, error: 'merge commit failed' })

        const stored = store.sessions.getSessionByNamespace(canonical.id, 'default')
        expect(stored?.blockedAckKeys ?? []).toContain(`notify:${base}`)
        expect(cache.getSession(canonical.id)?.blockedAck?.keys ?? []).toEqual(
            expect.arrayContaining([`notify:${base}`])
        )
        expect(cache.getSession(canonical.id)?.notifyUpdatedAt ?? 0).toBe(
            stored?.lastNotifyUpdatedAt ?? revisionBefore
        )
        engine.stop()
        store.close()
    })
})
