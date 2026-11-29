import { describe, expect, it } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import { SyncEngine } from './syncEngine'
import { TitleSuggestionService } from './titleSuggestion'
import type { Metadata } from '@hapi/protocol/types'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function fixture(shared = true, childMetadata: Partial<Metadata> = {}, flavor = 'codex', alreadyPublished = true) {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
    const source = engine.getOrCreateSession('parent', {
        path: '/tmp/work', host: 'test', machineId: 'machine', flavor, codexSessionId: 'native-parent',
        name: 'Current title', capabilities: { concurrentClients: shared,
            conversationHistory: { forkCurrent: true, forkAtMessage: true } }
    }, null, 'default')
    engine.handleSessionAlive({ sid: source.id, time: Date.now() })
    const child = shared ? engine.getOrCreateSession('child', {
        path: '/tmp/work', host: 'test', machineId: 'machine', flavor, codexSessionId: 'native-child',
        forkedFrom: source.id, capabilities: { concurrentClients: true }, ...childMetadata
    }, null, 'default') : undefined
    if (child && childMetadata.titleLocked === true) {
        const current = store.sessions.getSession(child.id)!
        store.sessions.updateSessionMetadata(child.id, { ...(current.metadata as Metadata), titleLocked: true },
            current.metadataVersion, 'default', { allowTitleUpdate: true, titleLocked: true })
        ;(engine as any).sessionCache.refreshSession(child.id)
    }
    if (child) engine.handleSessionAlive({ sid: child.id, time: Date.now() })
    const publication = { parentId: source.id, nativeSessionId: 'native-child' }
    if (child && alreadyPublished) engine.handleSessionReady({ sid: child.id, time: Date.now(), nativeForkHistoryPublished: publication })
    const internal = engine as any
    internal.rpcGateway.forkConversation = async () => ({ nativeSessionId: 'native-child',
        ...(child ? { sessionId: child.id } : {}) })
    internal.rpcGateway.spawnSession = async (...args: unknown[]) => ({ type: 'success', sessionId: args[12] })
    internal.waitForExactNativeForkBound = async () => true
    const setMetadata = (id: string, update: (metadata: Metadata) => Metadata) => {
        const current = store.sessions.getSession(id)!
        store.sessions.updateSessionMetadata(id, update(current.metadata as Metadata), current.metadataVersion, 'default')
        internal.sessionCache.refreshSession(id)
    }
    const message = (id: string, text: string, localId: string) => {
        store.messages.addMessage(id, { role: 'user', content: text }, localId)
        store.messages.markMessagesInvoked(id, [localId], Date.now())
    }
    return { store, engine, source, child, internal, setMetadata, message, publication,
        close() { engine.stop(); store.close() } }
}

describe('fork title generation', () => {
    it('never submits unverified RPC fork history even if its child emits normal readiness', async () => {
        const f = fixture(true, {}, 'codex', false)
        try {
            f.message(f.child!.id, 'EXCLUDED LATER TOPIC', 'unverified-turn')
            let submitted = 0
            f.internal.titleSuggestionService.suggestTitle = async () => { submitted++; return 'unsafe' }
            f.internal.rpcGateway.forkConversation = async () => {
                f.engine.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkHistoryPublished: f.publication })
                await flush()
                return { error: 'Native fork history does not match the completed-turn cutoff' }
            }
            expect(await f.engine.forkConversation(f.source.id, 'default')).toMatchObject({ type: 'error' })
            await flush()
            expect(submitted).toBe(0)
        } finally { f.close() }
    })

    it('defers title generation for a verified REST fork until its history is published', async () => {
        const f = fixture(true, {}, 'codex', false)
        try {
            const sid = f.child!.id
            const requests: string[] = []
            f.internal.titleSuggestionService.suggestTitle = async (id: string) => {
                requests.push(id)
                return 'Published title'
            }
            f.message(sid, 'First inherited prompt', 'partial')
            f.engine.handleSessionReady({ sid, time: Date.now() })
            expect(await f.engine.forkConversation(f.source.id, 'default')).toEqual({ type: 'success', sessionId: sid })
            await flush()
            expect(requests).toEqual([])
            expect(f.engine.getSession(sid)?.metadata?.forkTitleGenerationAttemptedAt).toBeUndefined()
            f.engine.handleSessionReady({ sid, time: Date.now(),
                nativeForkHistoryPublished: { ...f.publication, nativeSessionId: 'old-native-child' } })
            await flush()
            expect(requests).toEqual([])
            f.message(sid, 'Last inherited prompt', 'remaining')
            f.engine.handleSessionReady({ sid, time: Date.now(), nativeForkHistoryPublished: f.publication })
            f.engine.handleSessionReady({ sid, time: Date.now(), nativeForkHistoryPublished: f.publication })
            await flush()
            expect(requests).toEqual([sid])
            expect(f.engine.getSession(sid)?.metadata?.summary?.text).toBe('Published title')
        } finally { f.close() }
    })

    it("seeds an untitled native fork from the parent's first-prompt title", async () => {
        const f = fixture()
        try {
            f.setMetadata(f.source.id, metadata => ({ ...metadata, name: undefined, summary: undefined, promptTitle: 'Fix the parser' }))
            expect(await f.engine.forkConversation(f.source.id, 'default')).toMatchObject({ type: 'success' })
            expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Fork: Fix the parser')
        } finally { f.close() }
    })

    it('generates for a native shared fork readiness event and deduplicates the REST trigger', async () => {
        const seed = { text: 'Fork: Current title', updatedAt: 1 }
        const f = fixture(true, { summary: seed, forkTitleSeed: seed })
        try {
            let requests = 0
            let finish!: (title: string) => void
            f.internal.titleSuggestionService.suggestTitle = async () => {
                requests++
                return await new Promise<string>(resolve => { finish = resolve })
            }
            f.engine.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkTitleReady: true })
            f.engine.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkTitleReady: true })
            await flush()
            expect(requests).toBe(1)
            await f.engine.forkConversation(f.source.id, 'default')
            expect(requests).toBe(1)
            const reconnected = new SyncEngine(f.store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
            try {
                ;(reconnected as any).titleSuggestionService.suggestTitle = async () => { requests++; return 'Duplicate' }
                reconnected.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkTitleReady: true })
                expect(requests).toBe(1)
            } finally { reconnected.stop() }
            finish('Native terminal fork title')
            await flush()
            expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Native terminal fork title')
        } finally { f.close() }
    })
    it.each(['manual-name', 'manual-summary', 'locked', 'deleted', 'stopped'])(
        'does not apply an in-flight result after %s', async action => {
            const f = fixture()
            try {
                let finish!: (title: string) => void
                f.internal.titleSuggestionService.suggestTitle = () => new Promise<string>(resolve => { finish = resolve })
                const result = await f.engine.forkConversation(f.source.id, 'default')
                expect(result.type).toBe('success')
                const id = f.child!.id
                if (action === 'manual-name') await f.engine.renameSession(id, 'Chosen child name')
                if (action === 'manual-summary') await f.engine.updateSessionSummary(id, 'User-generated draft')
                if (action === 'locked') await f.engine.renameSession(id, undefined, true)
                if (action === 'deleted') f.store.sessions.deleteSession(id, 'default')
                if (action === 'stopped') f.engine.stop()
                finish('Provider result')
                await flush()
                expect((f.store.sessions.getSession(id)?.metadata as Metadata | undefined)?.summary?.text).not.toBe('Provider result')
                if (action === 'manual-name') expect(f.engine.getSession(id)?.metadata?.name).toBe('Chosen child name')
                if (action === 'manual-summary') expect(f.engine.getSession(id)?.metadata?.summary?.text).toBe('User-generated draft')
                if (action === 'manual-name' || action === 'manual-summary') {
                    expect(f.engine.getSession(id)?.metadata?.forkTitleSeed).toBeUndefined()
                    expect(f.engine.getSession(id)?.metadata?.forkTitleGenerationAttemptedAt).toBeUndefined()
                }
            } finally { f.close() }
        })

    it('does not save an untitled fork result after an intervening lock and unlock revoke its claim', async () => {
        const f = fixture()
        try {
            f.setMetadata(f.source.id, metadata => ({ ...metadata, name: undefined, summary: undefined, promptTitle: undefined }))
            let finish!: (title: string) => void
            f.internal.titleSuggestionService.suggestTitle = () => new Promise<string>(resolve => { finish = resolve })
            expect(await f.engine.forkConversation(f.source.id, 'default')).toMatchObject({ type: 'success' })
            const id = f.child!.id
            expect(f.engine.getSession(id)?.metadata?.summary).toBeUndefined()
            expect(f.engine.getSession(id)?.metadata?.forkTitleGenerationAttemptedAt).toBeNumber()
            await f.engine.renameSession(id, undefined, true)
            await f.engine.renameSession(id, undefined, false)
            finish('Revoked provider result')
            await flush()
            expect(f.engine.getSession(id)?.metadata?.summary).toBeUndefined()
        } finally { f.close() }
    })

    it.each(['unconfigured', 'failure', 'empty'])(
        'keeps the seed when the provider is %s and permits a later manual retry', async mode => {
            const f = fixture()
            try {
                if (mode === 'unconfigured') f.internal.titleSuggestionService = new TitleSuggestionService(f.store)
                else {
                    f.message(f.child!.id, 'Fork topic', 'prompt')
                    f.internal.titleSuggestionService = new TitleSuggestionService(f.store, { provider: {
                        suggest: async () => { if (mode === 'failure') throw new Error(mode); return '   ' }
                    } })
                }
                await f.engine.forkConversation(f.source.id, 'default')
                await flush()
                expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Fork: Current title')
                f.internal.titleSuggestionService.suggestTitle = async () => 'Manual retry result'
                const title = await f.engine.suggestSessionTitle(f.child!.id)
                await f.engine.updateSessionSummary(f.child!.id, title)
                expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Manual retry result')
            } finally { f.close() }
        })

    it.each(['claude', 'grok', 'pi'])(
        'uses the completed %s fork prefix and excludes its historical boundary and queued prompts', async flavor => {
            const f = fixture(false, {}, flavor)
            try {
                f.message(f.source.id, 'Earlier payment topic', 'before')
                f.message(f.source.id, 'Excluded boundary', 'boundary')
                f.message(f.source.id, 'Later source topic', 'after')
                f.setMetadata(f.source.id, metadata => ({ ...metadata, conversationHistoryPoints: { boundary: true } }))
                f.internal.rpcGateway.forkConversation = async () => {
                    // A row arriving during the native RPC must not enter the prefix.
                    f.store.messages.addMessage(f.source.id, { role: 'user', content: 'Queued source prompt' }, 'queued')
                    return { nativeSessionId: 'native-child' }
                }
                let prompt = ''
                f.internal.titleSuggestionService = new TitleSuggestionService(f.store, {
                    provider: { suggest: async value => { prompt = value; return 'Payment branch' } }
                })
                const result = await f.engine.forkConversation(f.source.id, 'default', 'boundary')
                if (result.type !== 'success') throw new Error(result.message)
                expect(result.type).toBe('success')
                await flush()
                expect(prompt).toContain('Earlier payment topic')
                expect(prompt).not.toContain('Excluded boundary')
                expect(prompt).not.toContain('Later source topic')
                expect(prompt).not.toContain('Queued source prompt')
                expect(f.engine.getSession(result.sessionId)?.metadata?.summary?.text).toBe('Payment branch')
                expect(f.engine.getSession(f.source.id)?.metadata?.name).toBe('Current title')
            } finally { f.close() }
        })

    it('reconciles a runner-spawned fork seed when the source is renamed during startup', async () => {
        const f = fixture(false, {}, 'claude')
        try {
            f.internal.rpcGateway.spawnSession = async (...args: unknown[]) => {
                await f.engine.renameSession(f.source.id, 'Renamed during spawn')
                return { type: 'success', sessionId: args[12] }
            }
            f.internal.titleSuggestionService = new TitleSuggestionService(f.store)
            const result = await f.engine.forkConversation(f.source.id, 'default')
            expect(result.type).toBe('success')
            if (result.type !== 'success') throw new Error(result.message)
            await flush()
            // Acceptance resolves the fallback, not the pre-spawn snapshot.
            expect(f.engine.getSession(result.sessionId)?.metadata?.summary?.text)
                .toBe('Fork: Renamed during spawn')
        } finally { f.close() }
    })
    it('passes the shared child history to the same provider service used by manual Generate', async () => {
        const f = fixture()
        try {
            f.message(f.source.id, 'Parent-only later topic', 'parent-only')
            f.message(f.child!.id, 'Actual fork topic', 'child-prompt')
            let prompt = ''
            f.internal.titleSuggestionService = new TitleSuggestionService(f.store, {
                provider: { suggest: async value => { prompt = value; return 'Child topic' } }
            })
            await f.engine.forkConversation(f.source.id, 'default')
            await flush()
            expect(prompt).toContain('Actual fork topic')
            expect(prompt).not.toContain('Parent-only later topic')
            expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Child topic')
            expect(f.engine.getSession(f.child!.id)?.metadata?.forkTitleSeed).toBeUndefined()
        } finally { f.close() }
    })

    it.each([{ name: 'Existing name' }, { summary: { text: 'Existing summary', updatedAt: 1 } }, { titleLocked: true }])(
        'preserves an already named or locked child: %j', async metadata => {
            const f = fixture(true, metadata)
            try {
                let requests = 0
                f.internal.titleSuggestionService.suggestTitle = async () => { requests++; return 'Unexpected' }
                await f.engine.forkConversation(f.source.id, 'default')
                expect(requests).toBe(0)
                expect(f.engine.getSession(f.child!.id)?.metadata).toMatchObject(metadata)
            } finally { f.close() }
        })

    it('does not invoke a provider when native fork fails', async () => {
        const f = fixture()
        try {
            let requests = 0
            f.internal.titleSuggestionService.suggestTitle = async () => { requests++; return 'Unexpected' }
            f.internal.rpcGateway.forkConversation = async () => { throw new Error('Native failure') }
            expect(await f.engine.forkConversation(f.source.id, 'default')).toMatchObject({ type: 'error' })
            expect(requests).toBe(0)
        } finally { f.close() }
    })

    it.each(['unrelated-update', 'rename', 'write-error'])(
        'rechecks title ownership after a metadata %s', async action => {
            const f = fixture()
            try {
                let finish!: (title: string) => void
                f.internal.titleSuggestionService.suggestTitle = () => new Promise<string>(resolve => { finish = resolve })
                await f.engine.forkConversation(f.source.id, 'default')
                const original = f.store.sessions.updateSessionMetadata.bind(f.store.sessions)
                let raced = false
                f.store.sessions.updateSessionMetadata = (...args) => {
                    if (!raced) {
                        raced = true
                        if (action === 'write-error') return { result: 'error' }
                        const current = f.store.sessions.getSession(f.child!.id)!
                        original(current.id, { ...(current.metadata as Metadata),
                            ...(action === 'rename' ? { name: 'Concurrent rename' } : { version: 'new-version' })
                        }, current.metadataVersion, 'default')
                    }
                    return original(...args)
                }
                finish('Provider result')
                await flush()
                const metadata = f.engine.getSession(f.child!.id)?.metadata
                expect(metadata?.summary?.text).toBe(action === 'unrelated-update' ? 'Provider result' : 'Fork: Current title')
                if (action === 'rename') expect(metadata?.name).toBe('Concurrent rename')
                if (action === 'unrelated-update') expect(metadata?.version).toBe('new-version')
            } finally { f.close() }
        })

    it('generates a title for an untitled fork when history is available', async () => {
        const f = fixture()
        try {
            f.setMetadata(f.source.id, metadata => ({ ...metadata, name: undefined }))
            f.message(f.child!.id, 'Untitled fork topic', 'prompt')
            f.internal.titleSuggestionService = new TitleSuggestionService(f.store, {
                provider: { suggest: async () => 'Untitled branch named' }
            })
            await f.engine.forkConversation(f.source.id, 'default')
            await flush()
            expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Untitled branch named')
        } finally { f.close() }
    })

    it('seeds the shared child and generates from its fork snapshot without waiting for another turn', async () => {
        const store = new Store(':memory:')
        const engine = new SyncEngine(store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            const source = engine.getOrCreateSession('parent', {
                path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'codex', codexSessionId: 'native-parent',
                name: 'Current parent title', capabilities: { concurrentClients: true, conversationHistory: { forkCurrent: true } }
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const child = engine.getOrCreateSession('child', {
                path: '/tmp/work', host: 'test', machineId: 'machine', flavor: 'codex', codexSessionId: 'native-child',
                forkedFrom: source.id, capabilities: { concurrentClients: true }
            }, null, 'default')
            engine.handleSessionAlive({ sid: child.id, time: Date.now() })
            engine.handleSessionReady({ sid: child.id, time: Date.now(),
                nativeForkHistoryPublished: { parentId: source.id, nativeSessionId: 'native-child' } })
            store.messages.addMessage(child.id, { role: 'user', content: 'Latest payment topic' }, 'prompt')
            store.messages.markMessagesInvoked(child.id, ['prompt'], Date.now())
            const internal = engine as any
            internal.rpcGateway.forkConversation = async () => ({ nativeSessionId: 'native-child', sessionId: child.id })
            let finish!: (value: string) => void
            let requested = false
            internal.titleSuggestionService.suggestTitle = async () => {
                requested = true
                return await new Promise<string>(resolve => { finish = resolve })
            }
            expect(await engine.forkConversation(source.id, 'default')).toEqual({ type: 'success', sessionId: child.id })
            expect(engine.getSession(child.id)?.metadata?.summary?.text).toBe('Fork: Current parent title')
            expect(requested).toBe(true)
            finish('Payment optimization')
            await new Promise(resolve => setTimeout(resolve, 0))
            expect(engine.getSession(child.id)?.metadata?.summary?.text).toBe('Payment optimization')
        } finally { engine.stop() }
    })
})

it('seeds and generates when native readiness sees titled Hub source but untitled child metadata', async () => {
    const f = fixture(true)
    try {
        let requests = 0
        f.internal.titleSuggestionService.suggestTitle = async () => {
            requests += 1
            return 'Native readiness title'
        }
        f.engine.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkTitleReady: true })
        await flush()
        expect(requests).toBe(1)
        const metadata = f.engine.getSession(f.child!.id)?.metadata
        expect(metadata?.summary?.text).toBe('Native readiness title')
        expect(metadata?.forkTitleSeed).toBeUndefined()
    } finally { f.close() }
})
it('does not seed a native readiness child from a parent in another namespace', async () => {
    const f = fixture(true)
    try {
        const foreign = f.engine.getOrCreateSession('foreign-parent', {
            path: '/tmp/foreign', host: 'test', machineId: 'machine', flavor: 'codex',
            codexSessionId: 'native-foreign', name: 'Foreign title',
            capabilities: { concurrentClients: true },
        }, null, 'other')
        f.setMetadata(f.child!.id, metadata => ({
            ...metadata,
            name: undefined,
            summary: undefined,
            forkTitleSeed: undefined,
            forkedFrom: foreign.id,
        }))
        let requests = 0
        f.internal.titleSuggestionService.suggestTitle = async () => {
            requests += 1
            throw new Error('provider unavailable')
        }
        f.engine.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkTitleReady: true })
        await flush()
        expect(requests).toBe(1)
        expect(f.engine.getSession(f.child!.id)?.metadata?.summary).toBeUndefined()
    } finally { f.close() }
})
it('keeps the accepted fork fallback when the source is renamed before publication', async () => {
    const f = fixture(true, {}, 'codex', false)
    try {
        const sid = f.child!.id
        f.internal.titleSuggestionService = new TitleSuggestionService(f.store)
        f.engine.handleSessionReady({ sid, time: Date.now() })
        expect(await f.engine.forkConversation(f.source.id, 'default')).toEqual({ type: 'success', sessionId: sid })
        expect(f.engine.getSession(sid)?.metadata?.summary?.text).toBe('Fork: Current title')
        await f.engine.renameSession(f.source.id, 'Renamed while publishing')
        f.engine.handleSessionReady({ sid, time: Date.now(), nativeForkHistoryPublished: f.publication })
        await flush()
        const metadata = f.engine.getSession(sid)?.metadata
        // Generation ran from the frozen acceptance seed, not the renamed source.
        expect(metadata?.forkTitleGenerationAttemptedAt).toBeNumber()
        expect(metadata?.summary?.text).toBe('Fork: Current title')
    } finally { f.close() }
})
it('keeps no fallback when the source was untitled at acceptance and is named later', async () => {
    const f = fixture(true, {}, 'codex', false)
    try {
        const sid = f.child!.id
        f.setMetadata(f.source.id, metadata => ({ ...metadata, name: undefined, summary: undefined, promptTitle: undefined }))
        f.internal.titleSuggestionService = new TitleSuggestionService(f.store)
        f.engine.handleSessionReady({ sid, time: Date.now() })
        expect(await f.engine.forkConversation(f.source.id, 'default')).toEqual({ type: 'success', sessionId: sid })
        expect(f.engine.getSession(sid)?.metadata?.summary).toBeUndefined()
        await f.engine.renameSession(f.source.id, 'Named after acceptance')
        f.engine.handleSessionReady({ sid, time: Date.now(), nativeForkHistoryPublished: f.publication })
        await flush()
        const metadata = f.engine.getSession(sid)?.metadata
        // Generation still ran, but it never adopts a title learned after acceptance.
        expect(metadata?.forkTitleGenerationAttemptedAt).toBeNumber()
        expect(metadata?.summary).toBeUndefined()
    } finally { f.close() }
})
it('clears a stale provisional fallback when the source is untitled at acceptance', async () => {
    const provisional = { text: 'Fork: Old source title', updatedAt: 1 }
    const f = fixture(true, { summary: provisional, forkTitleSeed: provisional }, 'codex', false)
    try {
        const sid = f.child!.id
        f.setMetadata(f.source.id, metadata => ({ ...metadata, name: undefined, summary: undefined, promptTitle: undefined }))
        f.internal.titleSuggestionService = new TitleSuggestionService(f.store)
        f.engine.handleSessionReady({ sid, time: Date.now() })
        expect(await f.engine.forkConversation(f.source.id, 'default')).toEqual({ type: 'success', sessionId: sid })
        const metadata = f.engine.getSession(sid)?.metadata
        // The copied provisional title cannot outlive the acceptance that found no source title.
        expect(metadata?.summary).toBeUndefined()
        expect(metadata?.forkTitleSeed).toBeUndefined()
    } finally { f.close() }
})
it('retries the persisted fork binding when the publication arrives', async () => {
    const f = fixture(true, {}, 'codex', false)
    try {
        const sid = f.child!.id
        const cache = f.internal.sessionCache
        const original = cache.markForkTitleBindingVerified.bind(cache)
        let attempts = 0
        cache.markForkTitleBindingVerified = (...args: unknown[]) => {
            attempts += 1
            return attempts === 1 ? false : (original as unknown as (...value: unknown[]) => boolean)(...args)
        }
        f.internal.titleSuggestionService.suggestTitle = async () => 'Generated after retry'
        expect(await f.engine.forkConversation(f.source.id, 'default')).toEqual({ type: 'success', sessionId: sid })
        expect(f.engine.getSession(sid)?.metadata?.forkTitleBindingVerified).toBeUndefined()
        f.engine.handleSessionReady({ sid, time: Date.now(), nativeForkHistoryPublished: f.publication })
        await flush()
        // The publication retried the failed write before generation used it.
        expect(attempts).toBe(2)
        expect(f.engine.getSession(sid)?.metadata?.forkTitleBindingVerified)
            .toEqual({ parentId: f.source.id, nativeSessionId: 'native-child' })
        expect(f.engine.getSession(sid)?.metadata?.summary?.text).toBe('Generated after retry')
    } finally { f.close() }
})
it('keeps the validated shared fork binding across a Hub restart until publication', async () => {
    const f = fixture(true, {}, 'codex', false)
    try {
        const sid = f.child!.id
        let originalRequests = 0
        f.internal.titleSuggestionService.suggestTitle = async () => { originalRequests++; return 'Unexpected' }
        expect(await f.engine.forkConversation(f.source.id, 'default')).toEqual({ type: 'success', sessionId: sid })
        await flush()
        expect(originalRequests).toBe(0)
        expect(f.engine.getSession(sid)?.metadata?.forkTitleBindingVerified)
            .toEqual({ parentId: f.source.id, nativeSessionId: 'native-child' })
        // The Hub restarts: its in-memory pairing is gone, the persisted binding is not.
        const restarted = new SyncEngine(f.store, {} as never, new RpcRegistry(), { broadcast() {} } as never)
        try {
            let requests = 0
            ;(restarted as any).titleSuggestionService.suggestTitle = async () => { requests++; return 'Restored title' }
            restarted.handleSessionReady({ sid, time: Date.now(), nativeForkHistoryPublished: f.publication })
            await flush()
            expect(requests).toBe(1)
            expect(restarted.getSession(sid)?.metadata?.summary?.text).toBe('Restored title')
        } finally { restarted.stop() }
    } finally { f.close() }
})
it('reconciles a stale CLI fork seed after an idle source rename before readiness claims generation', async () => {
    const seed = { text: 'Fork: Old', updatedAt: 1 }
    const f = fixture(true, { summary: seed, forkTitleSeed: seed })
    try {
        await f.engine.renameSession(f.source.id, 'New')
        f.internal.titleSuggestionService = new TitleSuggestionService(f.store)
        f.engine.handleSessionReady({ sid: f.child!.id, time: Date.now(), nativeForkTitleReady: true })
        await flush()
        await f.engine.forkConversation(f.source.id, 'default')
        await flush()
        expect(f.engine.getSession(f.child!.id)?.metadata?.summary?.text).toBe('Fork: New')
    } finally { f.close() }
})
