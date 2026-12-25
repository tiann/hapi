import { describe, expect, it } from 'bun:test'
import type { Database } from 'bun:sqlite'
import { Store } from './index'

describe('truncateMessagesFromLocalId', () => {
    it('deletes the target and later messages and bumps epoch', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('t', { path: '/tmp' }, null, 'default')

        // Mirror real delivery order: invoke each user turn before its agent reply
        // is written. Bulk-stamping invokedAt after the fact collapses timestamps and
        // can leave later agent rows "before" the rewind boundary.
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'one' } }, 'local-1')
        store.messages.markMessagesInvoked(session.id, ['local-1'], Date.now())
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'a1' } })
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'two' } }, 'local-2')
        store.messages.markMessagesInvoked(session.id, ['local-2'], Date.now())
        store.messages.addMessage(session.id, { role: 'agent', content: { type: 'text', text: 'a2' } })

        const beforeEpoch = store.messages.getMessageEpoch(session.id)
        const result = store.messages.truncateMessagesFromLocalId(session.id, 'local-2', [])
        expect(result.deleted).toBeGreaterThanOrEqual(2)
        expect(result.epoch).toBeGreaterThan(beforeEpoch)

        const remaining = store.messages.getAllMessages(session.id)
        expect(remaining.some((message) => message.localId === 'local-2')).toBe(false)
        expect(remaining.some((message) => message.localId === 'local-1')).toBe(true)
    })
})

describe('truncateMessagesFromLocalId upToSeq', () => {
    it('keeps rows created after the captured bound', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('t-bound', { path: '/tmp' }, null, 'default')
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'one' } }, 'local-1')
        store.messages.markMessagesInvoked(session.id, ['local-1'], Date.now())
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'two' } }, 'local-2')
        store.messages.markMessagesInvoked(session.id, ['local-2'], Date.now())
        const bound = Math.max(...store.messages.getAllMessages(session.id).map((m) => m.seq))
        store.messages.addMessage(session.id, { role: 'user', content: { type: 'text', text: 'later' } }, 'local-3')
        store.messages.markMessagesInvoked(session.id, ['local-3'], Date.now())

        const result = store.messages.truncateMessagesFromLocalId(session.id, 'local-2', [], bound)

        expect(result.deleted).toBe(1)
        expect(store.messages.getAllMessages(session.id).map((message) => message.localId)).toEqual(['local-1', 'local-3'])
    })
})

describe('truncateOpenCodeRewind invocation position', () => {
    for (const cutoffFirst of [true, false]) {
        it(`removes the invocation suffix when ${cutoffFirst ? 'the boundary' : 'a later turn'} was inserted first`, () => {
            const store = new Store(':memory:')
            const session = store.sessions.getOrCreateSession('ordered-rewind', { path: '/tmp' }, null, 'default')
            const at = Date.now() - 10_000
            const input = (localId: string, created: number, invoked: number) => {
                const message = store.messages.addMessage(session.id,
                    { role: 'user', content: { type: 'text', text: localId } }, localId, at + invoked, at + created)
                store.messages.markMessagesInvoked(session.id, [localId], at + invoked)
                return message
            }
            try {
                const first = input(cutoffFirst ? 'boundary' : 'later', 0, cutoffFirst ? 300 : 400)
                const prefix = input('prefix', 100, 100)
                const second = input(cutoffFirst ? 'later' : 'boundary', 200, cutoffFirst ? 400 : 300)
                const boundary = cutoffFirst ? first : second
                const beforeEpoch = store.messages.getMessageEpoch(session.id)
                expect(store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)).toBe(beforeEpoch + 1)
                expect(store.messages.getAllMessages(session.id).map(message => message.id)).toEqual([prefix.id])
                expect(store.messages.searchContentInSession('prefix', 'default', session.id).matches.map(match => match.messageId)).toEqual([prefix.id])
                expect(store.messages.searchContent('boundary', 'default')).toEqual([])
                expect(store.messages.searchContent('later', 'default')).toEqual([])
            } finally { store.close() }
        })
    }

    it('uses created_at for null invocation times and seq to break equal-position ties', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('rewind-ties', { path: '/tmp' }, null, 'default')
        const db = (store as unknown as { db: Database }).db
        const at = Date.now() - 10_000
        try {
            const add = (text: string) => store.messages.addMessage(session.id,
                { role: 'agent', content: { type: 'text', text } }, undefined, undefined, at)
            const prefix = add('tieprefix')
            const boundary = add('tieboundary')
            const suffix = add('tiesuffix')
            db.query('UPDATE messages SET invoked_at = NULL WHERE id IN (?, ?)').run(prefix.id, suffix.id)
            store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)
            expect(store.messages.getAllMessages(session.id).map(message => message.id)).toEqual([prefix.id])
        } finally { store.close() }
    })

    it('refuses a missing session boundary without deleting rows or bumping epoch', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('missing-rewind', { path: '/tmp' }, null, 'default')
        try {
            const first = store.messages.addMessage(session.id, { role: 'agent', content: 'keep' })
            const second = store.messages.addMessage(session.id, { role: 'agent', content: 'also keep' })
            const otherSession = store.sessions.getOrCreateSession('other-rewind', { path: '/tmp' }, null, 'other')
            const other = store.messages.addMessage(otherSession.id, { role: 'agent', content: 'other session' })
            const before = store.messages.getAllMessages(session.id)
            const epoch = store.messages.getMessageEpoch(session.id)
            for (const [seq, id] of [[999, first.id], [first.seq, second.id], [first.seq, other.id]] as const) {
                expect(() => store.messages.truncateOpenCodeRewind(session.id, seq, id)).toThrow('Rewind boundary not found')
            }
            expect(store.messages.getAllMessages(session.id)).toEqual(before)
            expect(store.messages.getMessageEpoch(session.id)).toBe(epoch)
        } finally { store.close() }
    })

    it('deletes a backfilled pair together when the cut falls between call and result, and keeps a pair fully before it', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('backfill-pair-rewind', { path: '/tmp' }, null, 'default')
        const otherSession = store.sessions.getOrCreateSession('backfill-pair-other', { path: '/tmp' }, null, 'other')
        const at = Date.now() - 10_000
        try {
            const keptLifetime = 'shell:0#11111111-1111-4111-8111-111111111111'
            const straddledLifetime = 'shell:0#22222222-2222-4222-8222-222222222222'
            const keptPair = store.messages.addBackfilledToolCallPair(
                session.id,
                {
                    content: { role: 'agent', content: { type: 'text', text: 'keptpaircall' } },
                    localId: `opencode-backfill:${keptLifetime}:call`,
                    createdAt: at + 100
                },
                {
                    content: { role: 'agent', content: { type: 'text', text: 'keptpairresult' } },
                    localId: `opencode-backfill:${keptLifetime}:result`,
                    createdAt: at + 200
                }
            )
            const plainBefore = store.messages.addMessage(
                session.id,
                { role: 'agent', content: { type: 'text', text: 'plainbefore' } },
                'plain-local-before',
                at + 250,
                at + 250
            )
            const straddledPair = store.messages.addBackfilledToolCallPair(
                session.id,
                {
                    content: { role: 'agent', content: { type: 'text', text: 'straddledcall' } },
                    localId: `opencode-backfill:${straddledLifetime}:call`,
                    createdAt: at + 300
                },
                {
                    content: { role: 'agent', content: { type: 'text', text: 'straddledresult' } },
                    localId: `opencode-backfill:${straddledLifetime}:result`,
                    createdAt: at + 500
                }
            )
            const otherSessionPair = store.messages.addBackfilledToolCallPair(
                otherSession.id,
                {
                    content: { role: 'agent', content: { type: 'text', text: 'othercall' } },
                    localId: `opencode-backfill:${straddledLifetime}:call`,
                    createdAt: at + 100
                },
                {
                    content: { role: 'agent', content: { type: 'text', text: 'otherresult' } },
                    localId: `opencode-backfill:${straddledLifetime}:result`,
                    createdAt: at + 200
                }
            )
            const boundary = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'rewindboundary' } },
                'user-boundary',
                at + 400,
                at + 400
            )
            store.messages.markMessagesInvoked(session.id, ['user-boundary'], at + 400)

            const beforeEpoch = store.messages.getMessageEpoch(session.id)
            expect(store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)).toBe(beforeEpoch + 1)

            expect(store.messages.getAllMessages(session.id).map(message => message.id)).toEqual([
                keptPair.call.id,
                keptPair.result.id,
                plainBefore.id
            ])
            expect(store.messages.searchContent('straddledcall', 'default')).toEqual([])
            expect(store.messages.searchContent('straddledresult', 'default')).toEqual([])
            expect(store.messages.searchContentInSession('keptpaircall', 'default', session.id).matches.map(match => match.messageId)).toEqual([keptPair.call.id])
            expect(store.messages.getAllMessages(otherSession.id).map(message => message.id)).toEqual([
                otherSessionPair.call.id,
                otherSessionPair.result.id
            ])
            expect(straddledPair.call.id).not.toBe(straddledPair.result.id)
        } finally { store.close() }
    })

    it('deletes a backfilled call when its partner result sits before the boundary', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('backfill-reverse-rewind', { path: '/tmp' }, null, 'default')
        const at = Date.now() - 10_000
        try {
            const lifetime = 'shell:0#33333333-3333-4333-8333-333333333333'
            store.messages.addBackfilledToolCallPair(
                session.id,
                {
                    content: { role: 'agent', content: { type: 'text', text: 'reversecall' } },
                    localId: `opencode-backfill:${lifetime}:call`,
                    createdAt: at + 500
                },
                {
                    content: { role: 'agent', content: { type: 'text', text: 'reverseresult' } },
                    localId: `opencode-backfill:${lifetime}:result`,
                    createdAt: at + 100
                }
            )
            const boundary = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'reverseboundary' } },
                'user-reverse-boundary',
                at + 300,
                at + 300
            )
            store.messages.markMessagesInvoked(session.id, ['user-reverse-boundary'], at + 300)

            store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id)
            expect(store.messages.getAllMessages(session.id)).toEqual([])
            expect(store.messages.searchContent('reversecall', 'default')).toEqual([])
            expect(store.messages.searchContent('reverseresult', 'default')).toEqual([])
        } finally { store.close() }
    })

    it('keeps a pair whole whose native message is retained, and drops one whose native message is not, by the native id not the clock', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('backfill-native-rewind', { path: '/tmp' }, null, 'default')
        const at = Date.now() - 10_000
        const backfillContent = (text: string, nativeMessageId: string) => ({
            role: 'agent',
            content: { type: 'text', text },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true, nativeMessageId }
        })
        const addPair = (name: string, nativeMessageId: string, callAt: number, resultAt: number) => {
            const lifetime = `shell:0#${name}`
            return store.messages.addBackfilledToolCallPair(
                session.id,
                { content: backfillContent(`${name}call`, nativeMessageId), localId: `opencode-backfill:${lifetime}:call`, createdAt: at + callAt },
                { content: backfillContent(`${name}result`, nativeMessageId), localId: `opencode-backfill:${lifetime}:result`, createdAt: at + resultAt }
            )
        }
        try {
            // Clock behind: wholly before the boundary, native message dropped.
            const droppedBehind = addPair('dropped-behind', 'native-dropped-1', 100, 200)
            // Clock ahead: wholly after the boundary, native message retained.
            const keptAhead = addPair('kept-ahead', 'native-kept-1', 500, 600)
            // Straddles the boundary: follows its native message.
            const straddledDropped = addPair('straddled-dropped', 'native-dropped-2', 300, 500)
            const straddledKept = addPair('straddled-kept', 'native-kept-2', 300, 500)
            const boundary = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'nativeboundary' } },
                'native-boundary',
                at + 400,
                at + 400
            )
            store.messages.markMessagesInvoked(session.id, ['native-boundary'], at + 400)
            const beforeEpoch = store.messages.getMessageEpoch(session.id)
            expect(store.messages.truncateOpenCodeRewind(
                session.id, boundary.seq, boundary.id, {
                    known: new Set(['native-dropped-1', 'native-kept-1', 'native-dropped-2', 'native-kept-2']),
                    retained: new Set(['native-kept-1', 'native-kept-2'])
                }
            )).toBe(beforeEpoch + 1)
            const remaining = new Set(store.messages.getAllMessages(session.id).map(message => message.id))
            expect(remaining.has(droppedBehind.call.id)).toBe(false)
            expect(remaining.has(droppedBehind.result.id)).toBe(false)
            expect(remaining.has(straddledDropped.call.id)).toBe(false)
            expect(remaining.has(straddledDropped.result.id)).toBe(false)
            expect(remaining.has(keptAhead.call.id)).toBe(true)
            expect(remaining.has(keptAhead.result.id)).toBe(true)
            expect(remaining.has(straddledKept.call.id)).toBe(true)
            expect(remaining.has(straddledKept.result.id)).toBe(true)
            expect(store.messages.searchContent('dropped-behindcall', 'default')).toEqual([])
            expect(store.messages.searchContent('dropped-behindresult', 'default')).toEqual([])
            expect(store.messages.searchContent('straddled-droppedcall', 'default')).toEqual([])
            expect(store.messages.searchContent('kept-aheadcall', 'default').length).toBeGreaterThan(0)
            expect(store.messages.searchContent('straddled-keptresult', 'default').length).toBeGreaterThan(0)
        } finally { store.close() }
    })

    it('treats a native id the checkpoint does not know like a row without one: positional, partner follows', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('backfill-foreign-native-rewind', { path: '/tmp' }, null, 'default')
        const at = Date.now() - 10_000
        const copiedContent = (text: string, nativeMessageId: string) => ({
            role: 'agent',
            content: { type: 'text', text },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true, nativeMessageId }
        })
        const addPair = (name: string, nativeMessageId: string, callAt: number, resultAt: number) => {
            const lifetime = `shell:0#${name}`
            return store.messages.addBackfilledToolCallPair(
                session.id,
                { content: copiedContent(`${name}call`, nativeMessageId), localId: `opencode-backfill:${lifetime}:call`, createdAt: at + callAt },
                { content: copiedContent(`${name}result`, nativeMessageId), localId: `opencode-backfill:${lifetime}:result`, createdAt: at + resultAt }
            )
        }
        try {
            // Fork copies: their native ids belong to the source session, not
            // to this session's own checkpoint.
            const behind = addPair('copied-behind', 'source-native-1', 100, 200)
            const straddled = addPair('copied-straddled', 'source-native-2', 300, 500)
            const boundary = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'foreignboundary' } },
                'foreign-boundary',
                at + 400,
                at + 400
            )
            store.messages.markMessagesInvoked(session.id, ['foreign-boundary'], at + 400)
            store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id, {
                known: new Set(['own-native']),
                retained: new Set(['own-native'])
            })
            expect(store.messages.getAllMessages(session.id).map(message => message.id)).toEqual([
                behind.call.id,
                behind.result.id
            ])
            expect(straddled.call.id).not.toBe(straddled.result.id)
            expect(store.messages.searchContent('copied-straddledcall', 'default')).toEqual([])
            expect(store.messages.searchContent('copied-straddledresult', 'default')).toEqual([])
        } finally { store.close() }
    })

    it('cuts rows without a native id positionally and drops a half-cut pair with its partner', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('backfill-no-native-rewind', { path: '/tmp' }, null, 'default')
        const at = Date.now() - 10_000
        const noNative = (kind: 'call' | 'result') => ({
            role: 'agent',
            content: { type: 'backfill', kind },
            meta: { sentFrom: 'cli', isBackfilledToolCall: true }
        })
        try {
            const behind = store.messages.addBackfilledToolCallPair(
                session.id,
                { content: noNative('call'), localId: 'opencode-backfill:legacy-behind:call', createdAt: at + 100 },
                { content: noNative('result'), localId: 'opencode-backfill:legacy-behind:result', createdAt: at + 200 }
            )
            const straddled = store.messages.addBackfilledToolCallPair(
                session.id,
                { content: noNative('call'), localId: 'opencode-backfill:legacy-straddled:call', createdAt: at + 300 },
                { content: noNative('result'), localId: 'opencode-backfill:legacy-straddled:result', createdAt: at + 500 }
            )
            const ahead = store.messages.addBackfilledToolCallPair(
                session.id,
                { content: noNative('call'), localId: 'opencode-backfill:legacy-ahead:call', createdAt: at + 500 },
                { content: noNative('result'), localId: 'opencode-backfill:legacy-ahead:result', createdAt: at + 600 }
            )
            const boundary = store.messages.addMessage(
                session.id,
                { role: 'user', content: { type: 'text', text: 'legacyboundary' } },
                'legacy-boundary',
                at + 400,
                at + 400
            )
            store.messages.markMessagesInvoked(session.id, ['legacy-boundary'], at + 400)
            store.messages.truncateOpenCodeRewind(session.id, boundary.seq, boundary.id, {
                known: new Set(['native-kept']),
                retained: new Set(['native-kept'])
            })
            expect(store.messages.getAllMessages(session.id).map(message => message.id)).toEqual([
                behind.call.id,
                behind.result.id
            ])
            expect(straddled.call.id).not.toBe(straddled.result.id)
            expect(ahead.call.id).not.toBe(ahead.result.id)
        } finally { store.close() }
    })
})
