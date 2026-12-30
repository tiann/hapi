import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol/types'
import { Store } from '../store'
import type { EventPublisher } from './eventPublisher'
import { SessionCache } from './sessionCache'

function setup() {
    const store = new Store(':memory:')
    const events: SyncEvent[] = []
    const publisher = { emit: (event: SyncEvent) => { events.push(event) } } as unknown as EventPublisher
    const cache = new SessionCache(store, publisher)
    const session = cache.getOrCreateSession(
        'turns-' + Math.random().toString(36).slice(2, 8),
        { path: '/tmp/project', host: 'mac', flavor: 'claude' },
        null,
        'default'
    )
    return { store, cache, session, events }
}

function turns(store: Store) {
    return store.turns.list('default', 0, Date.now() + 60_000)
}

it('sends active and thinking with every patch that carries a thinking revision (#2710)', () => {
    const { store, cache, session, events } = setup()
    try {
        const now = Date.now()
        cache.handleSessionAlive({ sid: session.id, time: now, thinking: false })
        cache.markMessageQueued(session.id, now)
        cache.handleSessionEnd({ sid: session.id, time: now })
        cache.handleSessionAlive({ sid: session.id, time: now, thinking: true })
        events.length = 0
        cache.noteTurnPromptDelivered(session.id, now)
        expect(events).toHaveLength(1)
        cache.handleSessionAlive({ sid: session.id, time: now, thinking: false })
        cache.markMessageQueued(session.id, now + 1)
        cache.expireInactive(now + 10 * 60_000)

        const patches = events.flatMap((event) => event.type === 'session-updated' ? [event.data as Record<string, unknown>] : [])
            .filter((data) => data.thinkingRevision !== undefined)
        expect(patches.map((data) => [data.active, data.thinking])).toEqual([[true, true], [true, false], [true, true], [false, false]])
    } finally {
        store.close()
    }
})

describe('SessionCache turn recording', () => {
    it('records a turn from thinking on to thinking off', () => {
        const { store, cache, session } = setup()
        try {
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
            expect(turns(store)).toEqual([])

            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            expect(turns(store)).toHaveLength(1)
            expect(turns(store)[0]).toMatchObject({ trigger: 'agent', endedAt: null })

            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
            expect(turns(store)[0]).toMatchObject({ endReason: 'idle' })
            expect(turns(store)[0]?.endedAt).not.toBeNull()
        } finally {
            store.close()
        }
    })

    it('knows a turn was interrupted until the agent is heard from again', () => {
        const { store, cache, session } = setup()
        try {
            const now = Date.now()
            cache.handleSessionAlive({ sid: session.id, time: now, thinking: false })
            cache.expireInactive(now + 10 * 60_000)
            expect(cache.getInterruptedAt(session.id)).toBeNull()

            cache.handleSessionAlive({ sid: session.id, time: now, thinking: true })
            const lastKeepalive = cache.getSession(session.id)!.activeAt
            cache.expireInactive(now + 10 * 60_000)
            expect(cache.getInterruptedAt(session.id)).toBe(lastKeepalive)

            cache.handleSessionAlive({ sid: session.id, time: now, thinking: false })
            expect(cache.getInterruptedAt(session.id)).toBeNull()

            cache.handleSessionAlive({ sid: session.id, time: now, thinking: true })
            const lastMessageAt = store.messages.addMessage(session.id, { role: 'agent', content: 'working' }).createdAt
            const restarted = new SessionCache(store, { emit: () => {} } as unknown as EventPublisher)
            restarted.closeTurnsLeftOpen(now + 60_000)
            expect(restarted.getInterruptedAt(session.id)).toBe(lastMessageAt)
        } finally {
            store.close()
        }
    })

    it('knows that an idle session was cut off while waiting for something', () => {
        for (const wait of [
            { backgroundTaskCount: 1 },
            { derivedToolWork: true },
            { metadata: { path: '/tmp/project', host: 'mac', waiting: { since: 1 } } },
            { metadata: { path: '/tmp/project', host: 'mac', peerReplyWaits: 1 } }
        ]) {
            const { store, cache, session } = setup()
            const { metadata } = session
            try {
                const now = Date.now()
                const alive = () => cache.handleSessionAlive({ sid: session.id, time: now, thinking: false })
                alive()
                cache.expireInactive(now + 60_000)
                expect(cache.getInterruptedWaitAt(session.id)).toBeNull()

                alive()
                Object.assign(cache.getSession(session.id)!, wait)
                expect(cache.getInterruptedWaitAt(session.id)).toBeNull()
                const lastKeepalive = cache.getSession(session.id)!.activeAt
                cache.expireInactive(now + 60_000)
                expect(cache.getInterruptedWaitAt(session.id)).toBe(lastKeepalive)
                expect(cache.getInterruptedAt(session.id)).toBeNull()

                alive()
                Object.assign(cache.getSession(session.id)!, wait)
                cache.handleSessionEnd({ sid: session.id, time: now })
                expect(cache.getInterruptedWaitAt(session.id)).toBeNull()

                Object.assign(cache.getSession(session.id)!, { metadata })
                alive()
                cache.expireInactive(now + 60_000)
                expect(cache.getInterruptedWaitAt(session.id)).toBeNull()
            } finally {
                store.close()
            }
        }
    })

    it('does not count a queued prompt as an interrupted turn until the agent got it', () => {
        for (const hubRestarts of [false, true]) {
            const { store, cache, session } = setup()
            try {
                const now = Date.now()
                cache.handleSessionAlive({ sid: session.id, time: now, thinking: false })
                for (const localId of ['earlier', 'command', 'prompt']) {
                    store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'hello' } }, localId)
                }
                store.messages.markMessagesInvoked(session.id, ['earlier'], now - 1)
                cache.markMessageQueued(session.id, now)
                let current = cache
                if (hubRestarts) {
                    current = new SessionCache(store, { emit: () => {} } as unknown as EventPublisher)
                    current.closeTurnsLeftOpen()
                } else {
                    cache.expireInactive(now + 10 * 60_000)
                }
                store.messages.markMessagesInvoked(session.id, ['command'], now + 1, { agentDelivered: false })
                expect(current.getInterruptedAt(session.id)).toBeNull()

                store.messages.markMessagesInvoked(session.id, ['prompt'], now + 1)
                expect(current.getInterruptedAt(session.id)).not.toBeNull()
            } finally {
                store.close()
            }
        }
    })

    it('starts a turn when a prompt is queued through the hub', () => {
        const { store, cache, session } = setup()
        try {
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
            const sentAt = Date.now() - 2_000
            cache.markMessageQueued(session.id, Date.now(), sentAt)

            expect(turns(store)).toHaveLength(1)
            expect(turns(store)[0]).toMatchObject({ trigger: 'hub_prompt', startedAt: sentAt, endedAt: null })
            // The agent picking it up doesn't start another one.
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            expect(turns(store)).toHaveLength(1)
        } finally {
            store.close()
        }
    })

    it('ends the turn when the session ends', () => {
        const { store, cache, session } = setup()
        try {
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            cache.handleSessionEnd({ sid: session.id, time: Date.now() })
            expect(turns(store)[0]).toMatchObject({ endReason: 'session_end' })
        } finally {
            store.close()
        }
    })

    it('ends an expired turn at the last keepalive, not when it was noticed', () => {
        const { store, cache, session } = setup()
        try {
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            const lastKeepalive = cache.getSession(session.id)!.activeAt
            cache.expireInactive(lastKeepalive + 301_000)
            expect(turns(store)[0]).toMatchObject({ endReason: 'expired', endedAt: lastKeepalive })
        } finally {
            store.close()
        }
    })

    it('records thinking changes that arrive as patches', () => {
        const { store, cache, session } = setup()
        try {
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
            expect(cache.applySessionPatch(session.id, { thinking: true })).toBe(true)
            expect(turns(store)[0]).toMatchObject({ trigger: 'patch', endedAt: null })
            expect(cache.applySessionPatch(session.id, { thinking: false })).toBe(true)
            expect(turns(store)[0]?.endedAt).not.toBeNull()
        } finally {
            store.close()
        }
    })

    function restart(store: Store): SessionCache {
        const restarted = new SessionCache(store, { emit: () => {} } as unknown as EventPublisher)
        restarted.closeTurnsLeftOpen()
        restarted.reloadAll()
        return restarted
    }

    it('continues a turn a hub restart cut short, however long the agent was quiet before it', () => {
        const { store, session } = setup()
        try {
            // A command ran for 30 minutes without a message, then the hub restarted.
            const startedAt = Date.now() - 30 * 60_000
            store.turns.open(session.id, 'default', startedAt, 'agent')
            store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'running tests' } }, undefined, null, startedAt + 60_000)

            const restarted = restart(store)
            restarted.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            expect(turns(store)).toHaveLength(1)
            expect(turns(store)[0]).toMatchObject({ startedAt, endedAt: null })
        } finally {
            store.close()
        }
    })

    it('preserves a stored footer when the agent resumes a turn a hub restart cut short (#1717 cold-review round 32)', () => {
        // The old process set a footer before it died mid-turn. On restart,
        // the fresh in-memory cache's `thinking` defaults to false, so the
        // runner's first keepalive (still `thinking: true`, genuinely
        // continuing the SAME interrupted turn) looks like an ordinary
        // false-to-true rising edge — which `markSessionActive`'s own
        // "a new turn invalidates the agent's last self-report" rule would
        // otherwise clear. `recordTurn` already distinguishes a genuine
        // resume from a new turn for its OWN bookkeeping; the clear must
        // respect that same distinction instead of re-deriving it (and
        // getting it wrong) from the bare `thinking` transition alone.
        const { store, session } = setup()
        try {
            store.sessions.setSessionLastNotify(session.id, {
                status: 'blocked', at: Date.now() - 60_000, note: 'needs creds'
            }, 'default')
            store.turns.open(session.id, 'default', Date.now() - 60_000, 'agent')

            const restarted = restart(store)
            restarted.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })

            expect(turns(store)).toHaveLength(1)
            expect(turns(store)[0]).toMatchObject({ endedAt: null })
            expect(restarted.getSession(session.id)?.lastNotify?.status).toBe('blocked')
        } finally {
            store.close()
        }
    })

    it('starts a new turn once the agent was seen idle after a restart', () => {
        const { store, session } = setup()
        try {
            store.turns.open(session.id, 'default', Date.now() - 60_000, 'agent')
            const restarted = restart(store)
            restarted.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: false })
            restarted.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })

            expect(turns(store)).toHaveLength(2)
            expect(turns(store)[0]?.endReason).toBe('hub_restart')
            expect(turns(store)[1]?.endedAt).toBeNull()
        } finally {
            store.close()
        }
    })

    it('starts a new turn for a prompt sent after a restart', () => {
        const { store, session } = setup()
        try {
            store.turns.open(session.id, 'default', Date.now() - 60_000, 'agent')
            const restarted = restart(store)
            restarted.markSessionActive(session.id)
            restarted.markMessageQueued(session.id)

            expect(turns(store)).toHaveLength(2)
            expect(turns(store)[0]?.endReason).toBe('hub_restart')
            expect(turns(store)[1]).toMatchObject({ trigger: 'hub_prompt', endedAt: null })
        } finally {
            store.close()
        }
    })

    it('keeps a merged-away session\'s turns', async () => {
        const { store, cache, session } = setup()
        const replacement = cache.getOrCreateSession('turns-new', { path: '/tmp/project', host: 'mac', flavor: 'claude' }, null, 'default')
        try {
            cache.handleSessionAlive({ sid: session.id, time: Date.now(), thinking: true })
            cache.handleSessionEnd({ sid: session.id, time: Date.now() })
            await cache.mergeSessions(session.id, replacement.id, 'default')
            expect(turns(store).map((turn) => turn.sessionId)).toEqual([replacement.id])
        } finally {
            store.close()
        }
    })
})
