import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { Store } from '../store'
import type { StoredMessage } from '../store/types'
import { projectDshForkProof } from './dshForkProof'

const user = (text: string, extra = {}, meta = {}) => ({ role: 'user', content: { type: 'text', text, ...extra }, meta: { sentFrom: 'webapp', deliveryMode: 'queue', ...meta } })
const agent = (data: unknown) => ({ role: 'agent', content: { type: 'codex', data }, meta: { sentFrom: 'cli' } })
const answer = (message: string, extra = {}) => agent({ type: 'message', message, ...extra })
const ready = { role: 'agent', content: { type: 'event', id: 'ready', data: { type: 'ready' } } }
const call = (callId: string) => agent({ type: 'tool-call', name: 'fixture_tool', callId, input: {}, status: 'completed' })
const result = (callId: string) => agent({ type: 'tool-call-result', callId, output: 'fixture output', is_error: false })

function rows(...contents: unknown[]): StoredMessage[] {
    return contents.map((content, i) => ({
        content, seq: i + 1, id: `stored-${i}`, sessionId: 'dsh-test', localId: `local-${i}`,
        // Intentionally decreasing; the strict projection does not use these.
        createdAt: 1_000 - i, invokedAt: 1_000 - i, scheduledAt: null
    }))
}

function digest(domain: string, value: unknown): string {
    return createHash('sha256').update(JSON.stringify([`dsh-fork-${domain}-v1`, value])).digest('hex')
}

const history = () => rows(user('same user'), answer('first assistant'), ready, user('same user'), answer('second assistant'))

describe('HAPI historical DSH proof projection', () => {
    it('uses exact invoked user localId and copies only the before-prefix', () => {
        const messages = history()
        expect(projectDshForkProof(messages, 'local-3')).toEqual({
            turns: [
                { inputDigest: digest('input', 'same user'), outputDigest: digest('output', ['first assistant']), toolCallIds: [] },
                { inputDigest: digest('input', 'same user'), outputDigest: digest('output', ['second assistant']), toolCallIds: [] }
            ],
            keptTurnCount: 1,
            prefix: messages.slice(0, 3)
        })
        for (const anchor of ['local-0', 'local-1', 'stored-3', 'same user', 'missing', '']) {
            expect(() => projectDshForkProof(messages, anchor)).toThrow('No completed DSH turn')
        }
    })

    it('preserves exact text, separates text by tool calls, and ignores reasoning, usage and ready only', () => {
        const messages = rows(user('  first\r\n🐇  '), answer(' A'), agent({ type: 'reasoning', message: 'private', id: 'think-1' }),
            answer('B '), call('call-z'), call('call-a'), result('call-a'), result('call-z'), answer('done', { id: 'text-1', streamSnapshot: true }),
            agent({ type: 'token_count' }), ready, user('second'), answer('tail'))
        expect(projectDshForkProof(messages, 'local-11').turns[0]).toEqual({
            inputDigest: digest('input', '  first\r\n🐇  '), outputDigest: digest('output', [' AB ', '', 'done']), toolCallIds: ['call-z', 'call-a']
        })
    })

    it('excludes ordinary pending rows and rejects pending anchor or ambiguous delivery', () => {
        const messages = rows(user('first'), user('pending'), answer('first response'), user('second'), answer('second response'))
        messages[1]!.invokedAt = null
        expect(projectDshForkProof(messages, 'local-3').prefix.map(row => row.localId)).toEqual(['local-0', 'local-2'])
        expect(() => projectDshForkProof(messages, 'local-1')).toThrow()
        messages[1]!.deliveryState = 'indeterminate'
        expect(() => projectDshForkProof(messages, 'local-3')).toThrow()
    })

    it('rejects missing leading rows, gaps, time-reordered rows, and duplicate local IDs', () => {
        const messages = history()
        for (const partial of [messages.slice(1), messages.filter((_, index) => index !== 2), [messages[1]!, messages[0]!, ...messages.slice(2)]]) {
            expect(() => projectDshForkProof(partial, 'local-3')).toThrow('verifiable DSH turn shape')
        }
        messages[0]!.localId = messages[3]!.localId
        expect(() => projectDshForkProof(messages, 'local-3')).toThrow('verifiable DSH turn shape')
    })

    it('can prove a persisted fork child with a copied ready row and new ACP turns', () => {
        const store = new Store(':memory:')
        try {
            const source = store.sessions.getOrCreateSession('proof-source', { path: '/synthetic' }, null, 'default')
            const child = store.sessions.getOrCreateSession('proof-child', { path: '/synthetic' }, null, 'default')
            const turn = (sessionId: string, id: string, response: string) => {
                store.messages.addMessage(sessionId, user(id), id)
                store.messages.markMessagesInvoked(sessionId, [id], 1)
                store.messages.addMessage(sessionId, answer(response))
                store.messages.addMessage(sessionId, ready)
            }
            turn(source.id, 'root-kept', 'root answer')
            turn(source.id, 'root-excluded', 'excluded answer')
            const root = projectDshForkProof(store.messages.getAllMessages(source.id), 'root-excluded')
            store.messages.copyMessagesToSession(child.id, root.prefix)
            turn(child.id, 'child-kept', 'child answer')
            turn(child.id, 'child-excluded', 'excluded answer')
            const proof = projectDshForkProof(store.messages.getAllMessages(child.id), 'child-excluded')
            expect(proof.keptTurnCount).toBe(2)
            expect(proof.turns[0]).toEqual(root.turns[0]!)
            expect(proof.prefix.map(row => row.content)).toEqual([
                user('root-kept'), answer('root answer'), ready, user('child-kept'), answer('child answer'), ready
            ])
        } finally {
            store.close()
        }
    })

    it('does not copy the idle archive notice, but still rejects an interruption before a turn is ready', () => {
        const archive = { role: 'agent', content: { type: 'event', data: { type: 'message', message: 'Session aborted' } } }
        const complete = rows(user('first'), answer('first response'), ready, archive, user('second'), answer('second response'), ready, archive)
        const proof = projectDshForkProof(complete, 'local-4')
        expect(proof.turns).toHaveLength(2)
        expect(proof.prefix).toEqual(complete.slice(0, 3))
        expect(() => projectDshForkProof(rows(user('first'), answer('partial'), archive, user('second'), answer('later')), 'local-3'))
            .toThrow('verifiable DSH turn shape')
        expect(() => projectDshForkProof(rows(user('first'), answer('complete'), ready, user('second'), answer('partial'), archive), 'local-3'))
            .toThrow('verifiable DSH turn shape')
    })

    it('rejects unsupported shapes even when they occur beyond the selected prefix', () => {
        const messages = history()
        for (const changed of [
            user('same user', { attachments: [{ path: '/fiction' }] }),
            user('same user', {}, { translatedFrom: 'original' }),
            user('same user', {}, { deliveryMode: 'steer' }),
            user('same user', {}, { sentFrom: 'hapi-system' })
        ]) {
            expect(() => projectDshForkProof([...messages.slice(0, 3), { ...messages[3]!, content: changed }, messages[4]!], 'local-3')).toThrow()
        }
        for (const changed of [answer('live', { live: true }), answer('head\n…[hapi: truncated 2 chars]…\ntail'),
            call('unfinished'), result('orphan'), agent({ type: 'generated-image' }), agent({ type: 'error' }),
            { role: 'agent', content: { type: 'event', data: { type: 'message', message: 'retrying' } } }]) {
            expect(() => projectDshForkProof([...messages.slice(0, 4), { ...messages[4]!, content: changed }], 'local-3')).toThrow()
        }
        expect(() => projectDshForkProof(messages.slice(0, 4), 'local-3')).toThrow()
        expect(() => projectDshForkProof(rows(user('first'), user('second'), answer('one batch reply')), 'local-1')).toThrow()
    })
})
