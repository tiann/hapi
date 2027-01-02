import { describe, expect, it } from 'bun:test'
import type { SyncEvent } from '@hapi/protocol'
import { toSessionSummary } from '@hapi/protocol'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { createPromptTitle } from './promptTitle'
import type { SessionCache } from './sessionCache'
import { SyncEngine } from './syncEngine'

const userText = (text: string) => ({ role: 'user', content: { type: 'text', text } })

describe('createPromptTitle', () => {
    it('collapses whitespace and truncates long prompts', () => {
        expect(createPromptTitle(userText('  Fix the\n\nlogin   redirect  '))).toBe('Fix the login redirect')
        const title = createPromptTitle(userText('a'.repeat(100)))
        expect(title).toHaveLength(80)
        expect(title?.endsWith('…')).toBe(true)
    })

    it('does not cut an emoji in half at the length limit', () => {
        expect(createPromptTitle(userText('a'.repeat(78) + '😀' + 'b'.repeat(20)))).toBe('a'.repeat(78) + '…')
    })

    it('ignores slash commands, empty prompts and agent output', () => {
        expect(createPromptTitle(userText('/compact'))).toBeNull()
        expect(createPromptTitle(userText('   '))).toBeNull()
        expect(createPromptTitle({ role: 'agent', content: { type: 'text', text: 'working' } })).toBeNull()
    })

    it('skips inline attachment references', () => {
        const blob = '/tmp/hapi-blobs/5225a255-2bcf-4750-a9b4-3387303b7ef2-Cz3xgz/1797710039985-0594fd3e-1c0b-4c55-9a53-1f0f2f0c7a11-image.png'
        const windowsBlob = 'C:\\Users\\me\\AppData\\Local\\Temp\\hapi-blobs\\5225a255\\1797710039985-image.png'

        expect(createPromptTitle(userText(`@${blob} @${blob}\n\nFix the login redirect`))).toBe('Fix the login redirect')
        expect(createPromptTitle(userText(`@${windowsBlob} Fix the login redirect`))).toBe('Fix the login redirect')
        expect(createPromptTitle(userText(`@${blob}`))).toBeNull()
        expect(createPromptTitle(userText(`@${blob} /compact`))).toBeNull()
        expect(createPromptTitle(userText('@src/login.ts fix the redirect'))).toBe('@src/login.ts fix the redirect')
        expect(createPromptTitle(userText('@src/hapi-blobs/index.ts'))).toBe('@src/hapi-blobs/index.ts')

        const spacedBlob = 'C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\hapi-blobs\\5225a255\\1797710039985-image.png'
        expect(createPromptTitle(userText(`@${spacedBlob} @${spacedBlob}\n\nFix the login redirect`))).toBe('Fix the login redirect')
    })
})

describe('prompt title', () => {
    function setup(metadata: Record<string, unknown> = {}) {
        const store = new Store(':memory:')
        const events: SyncEvent[] = []
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast: (event: SyncEvent) => events.push(event) } as never)
        const session = engine.getOrCreateSession('tag', { path: '/tmp/project', host: 'mac', ...metadata }, null, 'default')
        const receive = (content: unknown, localId?: string) => {
            const message = store.messages.addMessage(session.id, content, localId)
            engine.handleRealtimeEvent({ type: 'message-received', sessionId: session.id, message })
        }
        return { store, events, engine, session, receive }
    }

    it('titles an untitled session from its first prompt without blocking generated titles', async () => {
        const { store, events, engine, session, receive } = setup()
        try {
            receive(userText('/model sonnet'), 'command')
            expect(engine.getSession(session.id)?.metadata?.promptTitle).toBeUndefined()

            receive(userText('Fix the login redirect'), 'first')
            receive(userText('Also update the tests'), 'second')
            const summary = toSessionSummary(engine.getSession(session.id)!)
            expect(summary.metadata?.promptTitle).toBe('Fix the login redirect')
            expect(summary.metadata?.summary).toBeUndefined()
            const patch = events.find((event) => event.type === 'session-updated'
                && (event.data as { metadata?: { value?: { promptTitle?: string } } } | undefined)?.metadata?.value?.promptTitle)
            expect(patch?.type === 'session-updated' && patch.data).toEqual({
                metadata: { version: summary.metadataVersion, value: expect.objectContaining({ promptTitle: 'Fix the login redirect' }) }
            })

            expect(await (engine as unknown as { sessionCache: SessionCache }).sessionCache.updateAutomaticSessionSummary(session.id, 'Login redirect fix')).toBe(true)
            expect(engine.getSession(session.id)?.metadata?.summary?.text).toBe('Login redirect fix')
        } finally {
            engine.stop()
            store.close()
        }
    })

    it('leaves sessions that already have a title alone', () => {
        const { store, engine, session, receive } = setup({ name: 'Manual name' })
        try {
            receive(userText('Fix the login redirect'), 'first')
            expect(engine.getSession(session.id)?.metadata?.promptTitle).toBeUndefined()
        } finally {
            engine.stop()
            store.close()
        }
    })
})
