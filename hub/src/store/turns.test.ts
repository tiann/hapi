import { describe, expect, it } from 'bun:test'
import { Store } from './index'

function setup() {
    const store = new Store(':memory:')
    const session = store.sessions.getOrCreateSession('tag-a', { path: '/tmp/a', host: 'mac' }, null, 'default')
    return { store, session }
}

describe('TurnStore', () => {
    it('opens and closes turns, never ending before the start', () => {
        const { store, session } = setup()
        try {
            expect(store.turns.open(session.id, 'default', 1_000, 'hub_prompt')).toBe(true)
            expect(store.turns.close(session.id, 500, 'idle')).toBe(true)
            expect(store.turns.close(session.id, 9_000, 'idle')).toBe(false)

            const [turn] = store.turns.list('default', 0, 10_000)
            expect(turn).toMatchObject({ sessionId: session.id, startedAt: 1_000, endedAt: 1_000, endReason: 'idle', trigger: 'hub_prompt' })
        } finally {
            store.close()
        }
    })

    it('lists turns overlapping the window, open ones included', () => {
        const { store, session } = setup()
        try {
            store.turns.open(session.id, 'default', 1_000, 'agent')
            store.turns.close(session.id, 2_000, 'idle')
            store.turns.open(session.id, 'default', 5_000, 'agent')

            expect(store.turns.list('default', 1_500, 1_600).map((turn) => turn.startedAt)).toEqual([1_000])
            expect(store.turns.list('default', 2_000, 4_000)).toEqual([])
            expect(store.turns.list('default', 9_000, 10_000).map((turn) => turn.endedAt)).toEqual([null])
            expect(store.turns.list('other', 0, 10_000)).toEqual([])
        } finally {
            store.close()
        }
    })

    it('ends turns left open by a restart at the session\'s newest message', () => {
        const { store, session } = setup()
        const idle = store.sessions.getOrCreateSession('tag-b', { path: '/tmp/b', host: 'mac' }, null, 'default')
        try {
            store.turns.open(session.id, 'default', 1_000, 'agent')
            store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'working' } })
            store.turns.open(idle.id, 'default', 1_000, 'agent')

            const now = Date.now()
            expect(store.turns.closeDangling(now + 60_000, 10 * 60_000).sort()).toEqual([session.id, idle.id].sort())
            const turns = store.turns.list('default', 0, now + 120_000)
            const withMessage = turns.find((turn) => turn.sessionId === session.id)
            const withoutMessage = turns.find((turn) => turn.sessionId === idle.id)
            expect(withMessage?.endReason).toBe('hub_restart')
            expect(withMessage?.endedAt).toBeGreaterThanOrEqual(now - 5_000)
            expect(withMessage?.endedAt).toBeLessThanOrEqual(now + 5_000)
            // No message to go by: a zero-length turn rather than one running to now.
            expect(withoutMessage?.endedAt).toBe(1_000)
        } finally {
            store.close()
        }
    })

    it('lets an interrupted turn continue until a deadline counted from the restart', () => {
        const { store, session } = setup()
        const minute = 60_000
        try {
            store.turns.open(session.id, 'default', 1_000, 'agent')
            // No message for an hour before the restart: the turn ends long before it.
            const restart = 60 * minute
            store.turns.closeDangling(restart, 10 * minute)
            expect(store.turns.list('default', 0, restart)[0]?.endedAt).toBe(1_000)

            expect(store.turns.resumeInterrupted(session.id, restart + 11 * minute)).toBe(false)
            expect(store.turns.resumeInterrupted(session.id, restart + 5 * minute)).toBe(true)
            expect(store.turns.list('default', 0, restart)[0]?.endedAt).toBeNull()
            // Once resumed, it's an ordinary turn again.
            store.turns.close(session.id, restart + 6 * minute, 'idle')
            expect(store.turns.resumeInterrupted(session.id, restart + 7 * minute)).toBe(false)
        } finally {
            store.close()
        }
    })

    it('never continues a turn whose recovery was given up, or a turn that ended normally', () => {
        const { store, session } = setup()
        try {
            store.turns.open(session.id, 'default', 1_000, 'agent')
            store.turns.closeDangling(2_000, 10 * 60_000)
            store.turns.abandonRecovery(session.id)
            expect(store.turns.resumeInterrupted(session.id, 3_000)).toBe(false)

            store.turns.open(session.id, 'default', 4_000, 'agent')
            store.turns.close(session.id, 5_000, 'idle')
            expect(store.turns.resumeInterrupted(session.id, 5_500)).toBe(false)
        } finally {
            store.close()
        }
    })

    it('moves turns to the session that replaces it', () => {
        const { store, session } = setup()
        const replacement = store.sessions.getOrCreateSession('tag-c', { path: '/tmp/a', host: 'mac' }, null, 'default')
        try {
            store.turns.open(session.id, 'default', 1_000, 'agent')
            store.turns.close(session.id, 2_000, 'idle')
            store.turns.open(session.id, 'default', 3_000, 'agent')
            store.turns.open(replacement.id, 'default', 4_000, 'agent')

            store.turns.transferSession(session.id, replacement.id, 5_000)
            const turns = store.turns.list('default', 0, 10_000)
            expect(turns.every((turn) => turn.sessionId === replacement.id)).toBe(true)
            expect(turns.filter((turn) => turn.endedAt === null).map((turn) => turn.startedAt)).toEqual([4_000])
            expect(turns.find((turn) => turn.startedAt === 3_000)?.endedAt).toBe(5_000)
        } finally {
            store.close()
        }
    })

    it('goes away with its session', () => {
        const { store, session } = setup()
        try {
            store.turns.open(session.id, 'default', 1_000, 'agent')
            store.sessions.deleteSession(session.id, 'default')
            expect(store.turns.list('default', 0, 10_000)).toEqual([])
        } finally {
            store.close()
        }
    })

    it('excludes unconfirmed hub_prompt turns from completion provenance (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionHub = 5_000
            // Queued prompt after the wait, cancelled before delivery.
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            expect(store.turns.close(session.id, 3_000, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(false)

            // Confirm+close+footer timestamps are not a producing-turn link —
            // recorded provenance requires durable delivery (#2967).
            expect(store.turns.open(session.id, 'default', 4_000, 'hub_prompt')).toBe(true)
            expect(store.turns.confirmOpenHubPrompt(session.id, 4_500)).toBe(true)
            expect(store.turns.list('default', 0, 10_000).at(-1)?.trigger).toBe('hub_prompt')
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: 'done' } },
                undefined,
                undefined,
                completionHub,
                completionHub
            )
            expect(store.turns.close(session.id, completionHub + 100, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('rejects a later turn closing around a delayed footer (#2967)', () => {
        // Fast-runner timeline: footer authored at T+20s, wait at T+5s, later
        // turn confirms at T+10s; delayed footer arrives T+25s. Closing that
        // unrelated turn must not make the old footer eligible.
        const { store, session } = setup()
        try {
            const waitHub = 5_000
            const completionAuthorAt = 20_000
            const completionHub = 25_000
            expect(store.turns.open(session.id, 'default', 10_000, 'hub_prompt')).toBe(true)
            expect(store.turns.confirmOpenHubPrompt(session.id, 10_000)).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: 'old done' } },
                undefined,
                undefined,
                completionAuthorAt,
                completionHub
            )
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionAuthorAt
            )).toBe(false)
            expect(store.turns.close(session.id, completionHub + 100, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionAuthorAt
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('rejects a delayed footer after an unrelated delivered turn closes (#2967/#2992)', () => {
        // Bot Approach timeline: wait T+5s, unrelated prompt delivered T+12s /
        // turn closes T+24s, delayed done arrives T+25s (author T+20s). Delivery
        // window + timing alone must not make the old footer eligible.
        const { store, session } = setup()
        try {
            const waitHub = 5_000
            const turnStart = 12_000
            const deliveredAt = 12_000
            const turnEnd = 24_000
            const completionAuthorAt = 20_000
            const completionHub = 25_000
            expect(store.turns.open(session.id, 'default', turnStart, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'unrelated' } },
                'unrelated-prompt',
                undefined,
                turnStart,
                turnStart
            )
            store.messages.markMessagesInvoked(session.id, ['unrelated-prompt'], deliveredAt)
            expect(store.turns.close(session.id, turnEnd, 'idle')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: 'old done' } },
                undefined,
                undefined,
                completionAuthorAt,
                completionHub
            )
            // Timing inference would accept this today — keep the regression
            // red for the deferred peer path (#2992) even while auto-clear is off.
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionAuthorAt
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('rejects confirmation that happens after the completion arrival (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionHub = 5_000
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            // Queued before completion, confirmed after — must not count.
            expect(store.turns.confirmOpenHubPrompt(session.id, completionHub + 1_000)).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('accepts a closed delivered hub_prompt with no thinking heartbeat (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionHub = 5_000
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'go' } },
                'prompt-1',
                undefined,
                2_000,
                2_000
            )
            store.messages.markMessagesInvoked(session.id, ['prompt-1'], 2_500)
            // Footer arrives, then idle closes the turn after completionHub.
            expect(store.turns.close(session.id, completionHub + 1_000, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(true)
        } finally {
            store.close()
        }
    })

    it('accepts delivery before the wait when the hub_prompt turn overlaps it (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 3_000
            const completionHub = 5_000
            // Turn and delivery precede the wait; turn stays open across it.
            expect(store.turns.open(session.id, 'default', 1_000, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'go' } },
                'prompt-early',
                undefined,
                1_000,
                1_000
            )
            store.messages.markMessagesInvoked(session.id, ['prompt-early'], 1_500)
            expect(store.turns.close(session.id, completionHub + 500, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(true)
        } finally {
            store.close()
        }
    })

    it('rejects confirmation after footer authorship before hub arrival (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionAuthorAt = 3_000
            const completionHub = 5_000
            // Queued before the footer was written; confirmed after authorship.
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            expect(store.turns.confirmOpenHubPrompt(session.id, 4_000)).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionAuthorAt
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('rejects delivery after footer authorship before hub arrival (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionAuthorAt = 3_000
            const completionHub = 5_000
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'go' } },
                'prompt-late',
                undefined,
                2_000,
                2_000
            )
            store.messages.markMessagesInvoked(session.id, ['prompt-late'], 4_000)
            expect(store.turns.close(session.id, completionHub + 500, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionAuthorAt
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('rejects a turn that starts after the footer author time (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionAuthorAt = 3_000
            const completionHub = 5_000
            expect(store.turns.open(session.id, 'default', 4_000, 'hub_prompt')).toBe(true)
            expect(store.turns.confirmOpenHubPrompt(session.id, 4_500)).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionAuthorAt
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('accepts merge-cleared local_id when agent_delivered is set (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionHub = 5_000
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'go' } },
                'prompt-merged',
                undefined,
                2_000,
                2_000
            )
            store.messages.markMessagesInvoked(session.id, ['prompt-merged'], 2_500)
            // Simulate merge collision: clear local_id, keep delivery stamp.
            ;(store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } })
                .db.prepare(`
                    UPDATE messages
                    SET local_id = NULL, agent_delivered = 1
                    WHERE session_id = ? AND invoked_at IS NOT NULL
                `).run(session.id)
            expect(store.turns.close(session.id, completionHub + 500, 'idle')).toBe(true)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(true)
        } finally {
            store.close()
        }
    })

    it('rejects a cancelled hub_prompt that would borrow a later turn delivery (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionHub = 5_000
            // First turn queued then cancelled without delivery.
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            expect(store.turns.close(session.id, 2_500, 'idle')).toBe(true)
            // Second turn delivers; done arrives before it is confirmed or closed.
            expect(store.turns.open(session.id, 'default', 3_000, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'go' } },
                'prompt-2',
                undefined,
                3_000,
                3_000
            )
            store.messages.markMessagesInvoked(session.id, ['prompt-2'], 3_500)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(false)
        } finally {
            store.close()
        }
    })

    it('rejects an still-open delivered hub_prompt until the turn closes (#2967)', () => {
        const { store, session } = setup()
        try {
            const waitHub = 1_000
            const completionHub = 5_000
            expect(store.turns.open(session.id, 'default', 2_000, 'hub_prompt')).toBe(true)
            store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'go' } },
                'prompt-1',
                undefined,
                2_000,
                2_000
            )
            store.messages.markMessagesInvoked(session.id, ['prompt-1'], 2_500)
            expect(store.turns.hadProvenanceTurnForCompletion(
                session.id,
                waitHub,
                completionHub,
                completionHub
            )).toBe(false)
        } finally {
            store.close()
        }
    })
})
