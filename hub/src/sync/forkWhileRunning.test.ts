import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import type { RpcGateway } from './rpcGateway'

function fixture(flavor = 'codex') {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    const source = engine.getOrCreateSession('source', {
        path: '/tmp/work', host: 'test', machineId: 'machine', flavor,
        capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true, rewindToMessage: true } },
        conversationHistoryPoints: { retained: true, boundary: true },
        conversationHistoryTurns: { retained: 'turn-1', boundary: 'turn-2' }
    }, { controlledByUser: false }, 'default')
    engine.handleSessionAlive({ sid: source.id, time: Date.now(), thinking: true, mode: 'remote' })
    for (const id of ['retained', 'boundary', 'running']) {
        store.messages.addMessage(source.id, { role: 'user', content: id }, id)
        store.messages.markMessagesInvoked(source.id, [id], Date.now())
    }
    const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
    return { store, engine, source, rpc }
}

describe('historical forks while the source runs', () => {
    it('copies only the historical prefix even when the source receives events during native fork', async () => {
        const { store, engine, source, rpc } = fixture()
        try {
            rpc.forkConversation = async (_id, payload) => {
                expect(payload).toEqual({ messageLocalId: 'boundary' })
                store.messages.addMessage(source.id, { role: 'assistant', content: 'new streaming event' }, 'late')
                store.messages.markMessagesInvoked(source.id, ['late'], Date.now())
                return { nativeSessionId: 'child-native' }
            }
            rpc.spawnSession = async (...args) => ({ type: 'success', sessionId: args[12]! })
            const result = await engine.forkConversation(source.id, 'default', 'boundary')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            expect(store.messages.getAllMessages(result.sessionId).map(row => row.localId)).toEqual(['retained'])
            expect(engine.getSession(result.sessionId)?.metadata?.conversationHistoryTurns).toEqual({ retained: 'turn-1' })
            expect(engine.getSession(source.id)?.thinking).toBe(true)
            expect(store.messages.getAllMessages(source.id)).toHaveLength(4)
        } finally { engine.stop() }
    })

    for (const flavor of ['claude', 'pi', 'grok', 'agy', 'dsh']) {
        it(`retains the busy guard for ${flavor}`, async () => {
            const { engine, source } = fixture(flavor)
            try {
                expect(await engine.forkConversation(source.id, 'default', 'boundary'))
                    .toEqual({ type: 'error', message: 'Session is busy' })
            } finally { engine.stop() }
        })
    }

    it('rejects stale boundaries and concurrent history actions before another native mutation', async () => {
        const { engine, source, rpc } = fixture()
        try {
            expect(await engine.forkConversation(source.id, 'default', 'missing')).toMatchObject({ type: 'error' })
            expect(await engine.forkConversation(source.id, 'other', 'boundary')).toMatchObject({ type: 'error' })
            let release!: () => void
            rpc.forkConversation = async () => {
                await new Promise<void>(resolve => { release = resolve })
                throw new Error('native fork rejected')
            }
            const pending = engine.forkConversation(source.id, 'default', 'boundary')
            expect(await engine.forkConversation(source.id, 'default', 'boundary')).toEqual({
                type: 'error', message: 'Conversation history action already in progress'
            })
            release()
            expect(await pending).toEqual({ type: 'error', message: 'native fork rejected' })
            expect(engine.getSession(source.id)?.thinking).toBe(true)
        } finally { engine.stop() }
    })

    it('retains diverged-history and capability checks for a running Codex source', async () => {
        const { store, engine, source, rpc } = fixture()
        try {
            let calls = 0
            rpc.forkConversation = async () => { calls++; return { nativeSessionId: 'unused' } }
            const update = (more: Record<string, unknown>) => {
                const current = store.sessions.getSession(source.id)!
                store.sessions.updateSessionMetadata(source.id, { ...current.metadata as Record<string, unknown>, ...more },
                    current.metadataVersion, 'default', { touchUpdatedAt: false })
                ;(engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(source.id)
            }
            update({ conversationHistoryDiverged: true })
            expect(await engine.forkConversation(source.id, 'default', 'boundary')).toEqual({
                type: 'error', message: 'Conversation history is diverged; refuse further fork/rewind'
            })
            update({ conversationHistoryDiverged: false, capabilities: {} })
            expect(await engine.forkConversation(source.id, 'default', 'boundary')).toEqual({
                type: 'error', message: 'Historical fork is not supported for this session'
            })
            expect(calls).toBe(0)
        } finally { engine.stop() }
    })
})

describe('opencode fork-at-message exclusive boundary', () => {
    it('pins the copied hub prefix to the native before-boundary user message', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const source = engine.getOrCreateSession('source', {
            path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'opencode',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true, rewindToMessage: true } },
            conversationHistoryPoints: { first: true, second: true },
            conversationHistoryIndexes: { first: 0, second: 1 },
            opencodeHistoryCheckpoint: { sessionId: 'acp-1', messageIds: ['n_first', 'n_a1', 'n_second'], userMessageIds: ['n_first', 'n_second'], localMessageIds: [] }
        }, { controlledByUser: false }, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote' })
        for (const id of ['first', 'second']) {
            store.messages.addMessage(source.id, { role: 'user', content: id }, id)
            store.messages.markMessagesInvoked(source.id, [id], Date.now())
        }
        const checkpoint = source.metadata!.opencodeHistoryCheckpoint!
        const indexes = source.metadata!.conversationHistoryIndexes!
        const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        try {
            let requestedBefore: string | undefined
            rpc.forkConversation = async (_id, payload) => {
                expect(payload).toEqual({ messageLocalId: 'second' })
                // The CLI forks at the native user message identified by the
                // boundary's index; the copied prefix must end before it.
                requestedBefore = checkpoint.userMessageIds[indexes.second]
                expect(requestedBefore).toBe('n_second')
                return { nativeSessionId: 'child-native',
                    opencodeHistoryCheckpoint: { sessionId: 'child-native', messageIds: ['n_first'], userMessageIds: ['n_first'], localMessageIds: [] } }
            }
            rpc.spawnSession = async (...args) => {
                const childId = args[12]!
                const resumeNative = args[8]!
                const current = store.sessions.getSession(childId)!
                store.sessions.updateSessionMetadata(childId,
                    { ...current.metadata as Record<string, unknown>, opencodeSessionId: resumeNative },
                    current.metadataVersion, 'default', { touchUpdatedAt: false })
                ;(engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(childId)
                engine.handleSessionAlive({ sid: childId, time: Date.now(), mode: 'remote' })
                engine.handleSessionReady({ sid: childId, time: Date.now() })
                return { type: 'success', sessionId: childId }
            }
            const result = await engine.forkConversation(source.id, 'default', 'second')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            // The child's copied hub transcript ends exactly before the forked
            // prompt: its last user localId is the prompt before the boundary,
            // and the child's native checkpoint holds exactly the user messages
            // preceding the native `before` id — the same exclusive boundary.
            const copiedUsers = store.messages.getAllMessages(result.sessionId)
                .filter(row => (row.content as { role?: string } | null)?.role === 'user').map(row => row.localId)
            expect(copiedUsers).toEqual(['first'])
            const nativeBeforePrevious = checkpoint.userMessageIds[indexes.second - 1]
            expect(nativeBeforePrevious).toBe('n_first')
            const child = engine.getSession(result.sessionId)
            expect(child?.metadata?.opencodeHistoryCheckpoint?.userMessageIds).toEqual([nativeBeforePrevious])
            expect(child?.metadata?.opencodeSessionId).toBe('child-native')
            expect(requestedBefore).toBe('n_second')
        } finally { engine.stop() }
    })
})

describe('fork prefix copies a backfilled pair whole or not at all', () => {
    it('drops a pair straddling the fork boundary and copies a pair wholly before it whole', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const source = engine.getOrCreateSession('source', {
            path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'opencode',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true, rewindToMessage: true } },
            opencodeHistoryCheckpoint: { sessionId: 'acp-1', messageIds: ['n_first', 'n_second'], userMessageIds: ['n_first', 'n_second'], localMessageIds: [] }
        }, { controlledByUser: false }, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote' })
        const at = Date.now() - 10_000
        const keptLifetime = 'shell:0#11111111-1111-4111-8111-111111111111'
        const straddledLifetime = 'shell:0#22222222-2222-4222-8222-222222222222'
        const backfillRow = (lifetime: string, kind: 'call' | 'result', text: string, createdAt: number) => ({
            content: { role: 'agent', content: { type: 'text', text } },
            localId: `opencode-backfill:${lifetime}:${kind}`,
            createdAt
        })
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'first' } }, 'first', null, at + 50)
        store.messages.markMessagesInvoked(source.id, ['first'], at + 50)
        store.messages.addBackfilledToolCallPair(source.id,
            backfillRow(keptLifetime, 'call', 'keptcall', at + 100),
            backfillRow(keptLifetime, 'result', 'keptresult', at + 200))
        store.messages.addBackfilledToolCallPair(source.id,
            backfillRow(straddledLifetime, 'call', 'straddledcall', at + 300),
            backfillRow(straddledLifetime, 'result', 'straddledresult', at + 500))
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'second' } }, 'second', null, at + 400)
        store.messages.markMessagesInvoked(source.id, ['second'], at + 400)
        const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        try {
            rpc.forkConversation = async (_id, payload) => {
                expect(payload).toEqual({ messageLocalId: 'second' })
                return { nativeSessionId: 'child-native',
                    opencodeHistoryCheckpoint: { sessionId: 'child-native', messageIds: ['n_first'], userMessageIds: ['n_first'], localMessageIds: [] } }
            }
            rpc.spawnSession = async (...args) => {
                const childId = args[12]!
                const resumeNative = args[8]!
                const current = store.sessions.getSession(childId)!
                store.sessions.updateSessionMetadata(childId,
                    { ...current.metadata as Record<string, unknown>, opencodeSessionId: resumeNative },
                    current.metadataVersion, 'default', { touchUpdatedAt: false })
                ;(engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(childId)
                engine.handleSessionAlive({ sid: childId, time: Date.now(), mode: 'remote' })
                engine.handleSessionReady({ sid: childId, time: Date.now() })
                return { type: 'success', sessionId: childId }
            }
            const result = await engine.forkConversation(source.id, 'default', 'second')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            // The straddled pair's call sits before the boundary but its
            // result after it: the child copies neither row, while the plain
            // row and the pair wholly before the boundary are copied as is.
            expect(store.messages.getAllMessages(result.sessionId).map(row => row.localId)).toEqual([
                'first',
                `opencode-backfill:${keptLifetime}:call`,
                `opencode-backfill:${keptLifetime}:result`
            ])
        } finally { engine.stop() }
    })
})

describe('fork prefix leaves checkpoint-mapped backfill pairs out', () => {
    const MAPPED_LIFETIME = 'shell:0#11111111-1111-4111-8111-111111111111'
    const UNKNOWN_LIFETIME = 'shell:0#22222222-2222-4222-8222-222222222222'
    const SPLIT_LIFETIME = 'shell:0#33333333-3333-4333-8333-333333333333'

    function fixture(checkpointOverrides: { localPublicationPending?: true } = {}) {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        const source = engine.getOrCreateSession('source', {
            path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'opencode',
            opencodeSessionId: 'acp-1',
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true, rewindToMessage: true } },
            conversationHistoryIndexes: { first: 0, second: 1 },
            opencodeHistoryCheckpoint: {
                sessionId: 'acp-1',
                messageIds: ['n_first', 'n_a1', 'n_second'],
                userMessageIds: ['n_first', 'n_second'],
                localMessageIds: [],
                ...checkpointOverrides
            }
        }, { controlledByUser: false }, 'default')
        engine.handleSessionAlive({ sid: source.id, time: Date.now(), mode: 'remote' })
        const at = Date.now() - 10_000
        const backfillRow = (lifetime: string, kind: 'call' | 'result', text: string, createdAt: number, nativeMessageId: string) => ({
            content: { role: 'agent', content: { type: 'text', text }, meta: { sentFrom: 'cli', isBackfilledToolCall: true, nativeMessageId } },
            localId: `opencode-backfill:${lifetime}:${kind}`,
            createdAt
        })
        store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'first' } }, 'first', null, at + 50)
        store.messages.markMessagesInvoked(source.id, ['first'], at + 50)
        const rpc = (engine as unknown as { rpcGateway: RpcGateway }).rpcGateway
        const spawnChild = async (...args: unknown[]) => {
            const childId = args[12] as string
            const current = store.sessions.getSession(childId)!
            store.sessions.updateSessionMetadata(childId,
                { ...current.metadata as Record<string, unknown>, opencodeSessionId: args[8] },
                current.metadataVersion, 'default', { touchUpdatedAt: false })
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): void } }).sessionCache.refreshSession(childId)
            engine.handleSessionAlive({ sid: childId, time: Date.now(), mode: 'remote' })
            engine.handleSessionReady({ sid: childId, time: Date.now() })
            return { type: 'success' as const, sessionId: childId }
        }
        const addBoundaryPrompt = () => {
            store.messages.addMessage(source.id, { role: 'user', content: { type: 'text', text: 'second' } }, 'second', null, at + 400)
            store.messages.markMessagesInvoked(source.id, ['second'], at + 400)
        }
        return { store, engine, source, rpc, at, spawnChild, backfillRow, addBoundaryPrompt }
    }

    const childCheckpoint = {
        sessionId: 'child-native', messageIds: ['c_first'], userMessageIds: ['c_first'], localMessageIds: []
    }

    it('does not copy a checkpoint-mapped pair before the boundary and the preview does not count it', async () => {
        const { store, engine, source, rpc, at, spawnChild, backfillRow, addBoundaryPrompt } = fixture()
        try {
            store.messages.addBackfilledToolCallPair(source.id,
                backfillRow(MAPPED_LIFETIME, 'call', 'mappedcall', at + 100, 'n_a1'),
                backfillRow(MAPPED_LIFETIME, 'result', 'mappedresult', at + 150, 'n_a1'))
            addBoundaryPrompt()
            const preview = await engine.forkPreview(source.id, 'default', 'message', 'second')
            expect(preview.type).toBe('success')
            if (preview.type !== 'success') throw new Error(preview.message)
            expect(preview.preview.keptTail.map(row => row.localId)).toEqual(['first'])
            expect(preview.preview.counts).toEqual({ kept: 1, excluded: 1 })
            rpc.forkConversation = async () => ({ nativeSessionId: 'child-native', opencodeHistoryCheckpoint: childCheckpoint })
            rpc.spawnSession = spawnChild
            const result = await engine.forkConversation(source.id, 'default', 'second')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            // The pair's native id is in the source checkpoint: the fork
            // leaves the whole pair out wherever its rows sit.
            expect(store.messages.getAllMessages(result.sessionId).map(row => row.localId)).toEqual(['first'])
        } finally { engine.stop() }
    })

    it('copies a pair the checkpoint does not know whole inside the prefix and drops a pair the boundary splits', async () => {
        const { store, engine, source, rpc, at, spawnChild, backfillRow, addBoundaryPrompt } = fixture()
        try {
            store.messages.addBackfilledToolCallPair(source.id,
                backfillRow(UNKNOWN_LIFETIME, 'call', 'unknowncall', at + 100, 'n_unknown'),
                backfillRow(UNKNOWN_LIFETIME, 'result', 'unknownresult', at + 150, 'n_unknown'))
            addBoundaryPrompt()
            store.messages.addBackfilledToolCallPair(source.id,
                backfillRow(SPLIT_LIFETIME, 'call', 'splitcall', at + 300, 'n_unknown'),
                backfillRow(SPLIT_LIFETIME, 'result', 'splitresult', at + 500, 'n_unknown'))
            rpc.forkConversation = async () => ({ nativeSessionId: 'child-native', opencodeHistoryCheckpoint: childCheckpoint })
            rpc.spawnSession = spawnChild
            const result = await engine.forkConversation(source.id, 'default', 'second')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            // An id the checkpoint does not know keeps the positional
            // selection: the pair wholly inside the prefix is copied whole
            // with its recorded id, while the pair the positional boundary
            // splits loses both rows.
            const copied = store.messages.getAllMessages(result.sessionId)
            expect(copied.map(row => row.localId)).toEqual([
                'first',
                `opencode-backfill:${UNKNOWN_LIFETIME}:call`,
                `opencode-backfill:${UNKNOWN_LIFETIME}:result`
            ])
            for (const row of copied.filter(row => row.localId?.startsWith('opencode-backfill:'))) {
                expect((row.content as { meta?: { nativeMessageId?: string } }).meta?.nativeMessageId).toBe('n_unknown')
            }
        } finally { engine.stop() }
    })

    it('follows the positional selection when the checkpoint is unverified', async () => {
        const { store, engine, source, rpc, at, spawnChild, backfillRow, addBoundaryPrompt } = fixture({ localPublicationPending: true })
        try {
            store.messages.addBackfilledToolCallPair(source.id,
                backfillRow(MAPPED_LIFETIME, 'call', 'pendingcall', at + 100, 'n_a1'),
                backfillRow(MAPPED_LIFETIME, 'result', 'pendingresult', at + 150, 'n_a1'))
            addBoundaryPrompt()
            rpc.forkConversation = async () => ({ nativeSessionId: 'child-native', opencodeHistoryCheckpoint: childCheckpoint })
            rpc.spawnSession = spawnChild
            const result = await engine.forkConversation(source.id, 'default', 'second')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            // An unverified checkpoint maps nothing: the pair keeps the
            // positional selection and its recorded id is not rewritten.
            const copied = store.messages.getAllMessages(result.sessionId)
            expect(copied.map(row => row.localId)).toEqual([
                'first',
                `opencode-backfill:${MAPPED_LIFETIME}:call`,
                `opencode-backfill:${MAPPED_LIFETIME}:result`
            ])
            for (const row of copied.filter(row => row.localId?.startsWith('opencode-backfill:'))) {
                expect((row.content as { meta?: { nativeMessageId?: string } }).meta?.nativeMessageId).toBe('n_a1')
            }
        } finally { engine.stop() }
    })
})

describe('latest completed mode admission', () => {
    it('fails closed for old Runner capabilities and non-Codex sessions', async () => {
        const { engine, source, rpc } = fixture();
        try {
            let calls = 0;
            rpc.forkConversation = async () => { calls++; return { nativeSessionId: 'unused' }; };
            expect(await engine.forkConversation(source.id, 'default', undefined, true)).toMatchObject({ type: 'error' });
            expect(calls).toBe(0);
        } finally { engine.stop(); }
    });
    it('requires a verified shared child rather than copying a moving source tail', async () => {
        const { engine, store, source, rpc } = fixture();
        try {
            const current = store.sessions.getSession(source.id)!;
            store.sessions.updateSessionMetadata(source.id, { ...current.metadata as object,
                capabilities: { conversationHistory: { forkCurrent: true, forkLatestCompleted: true } } }, current.metadataVersion, 'default');
            (engine as any).sessionCache.refreshSession(source.id);
            rpc.forkConversation = async (_id, payload) => {
                expect(payload).toEqual({ latestCompleted: true });
                return { nativeSessionId: 'unverified' };
            };
            expect(await engine.forkConversation(source.id, 'default', undefined, true)).toEqual({
                type: 'error', message: 'Runner did not verify the completed-turn fork boundary'
            });
            expect(engine.getSession(source.id)?.thinking).toBe(true);
        } finally { engine.stop(); }
    });
});
